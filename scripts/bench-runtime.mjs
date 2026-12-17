import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createSupervisedModuleSpec } from '../src/module/spec.js';
import { ModuleInstances } from '../src/runtime/module-instances.js';
import { ModuleRuntime } from '../src/runtime/module-runtime.js';
import { validateModuleRecord } from '../src/runtime/module-state.js';
import { ModuleStore } from '../src/runtime/module-store.js';
import { NativeLedger } from '../src/runtime/native-ledger.js';
import { canonical, sha256 } from '../src/store/canonical.js';

const { values } = parseArgs({ options: {
  sizes: { type: 'string', default: '100' },
  runs: { type: 'string', default: '1' },
} });
function positive(text, max) {
  if (!/^[1-9]\d*$/.test(text) || Number(text) > max) throw new Error(`Expected integer 1..${max}, got '${text}'`);
  return Number(text);
}
const sizes = values.sizes.split(',').map(text => positive(text, 10000));
const runs = positive(values.runs, 20);

// Exercise the native call, ledger and delivery APIs. No Host or model is attached.
async function populate(record, count) {
  const { rootId: id, module } = record;
  const runtime = new ModuleRuntime({}, { adapter: {} });
  const registry = new ModuleInstances(record);
  const ledger = new NativeLedger(record);
  const root = { id, record, registry, ledger };
  await ledger.registerActor({ id, role: 'Coordinator' });
  const { id: instanceId } = registry.instantiate({ ownerId: id, alias: 'bench', module });
  const member = { id: 'bench-supervisor', role: 'Supervisor', ownerId: id, supervisorId: id, instanceId, position: module.entry };
  record.sessions.push(member);
  await ledger.registerActor({ id: member.id, role: member.role, supervisorId: id, group: instanceId });
  for (let i = 0; i < count; i++) {
    const objective = `Inspect sample ${i}`;
    const call = registry.beginCall(instanceId, id, { objective });
    const context = { callId: call.id, instanceId, contractHash: call.contractHash };
    const task = await runtime.task(root, id, member.role, objective, context);
    registry.bindTask(call.id, task.id);
    await runtime.signedDelivery(root, task, member, { purpose: 'call', instanceId, callId: call.id },
      { objective, inputs: {}, constraints: [], acceptance: [], outputContract: call.outputContract });
    registry.transition(call.id, id, 'running');
    const delivery = record.deliveries.at(-1);
    delivery.state = 'sent';
    delivery.sentAt = Date.now();
    await ledger.start(member.id, task.id, delivery.assignment);
    const { result } = registry.complete(call.id, { summary: 'Checked' });
    await ledger.complete(member.id, task.id, { ...delivery.assignment, result });
    delivery.state = 'acknowledged';
    registry.accept(call.id, id, 'accept');
  }
}

async function treeBytes(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) total += await treeBytes(path);
    if (entry.isFile()) total += (await stat(path)).size;
  }
  return total;
}

async function measure(workspace, count) {
  const anchors = new Map();
  const anchor = {
    async read(id) { return anchors.get(id) ?? null; },
    async write(id, value) { anchors.set(id, structuredClone(value)); },
  };
  const options = { workspace, rootId: 'bench', key: 'b'.repeat(64), anchor };
  const store = await ModuleStore.initialize({ ...options, module: createSupervisedModuleSpec() });
  try {
    const { record } = store;
    await populate(record, count);
    const rootStateBytes = Buffer.byteLength(canonical(record));
    for (let run = 1; run <= runs; run++) {
      const before = await treeBytes(workspace);
      const start = performance.now();
      validateModuleRecord(record);
      const validated = performance.now();
      await store.save(record); // Includes its own validation and real filesystem sync.
      const saved = performance.now();
      const journalGrowthBytes = await treeBytes(workspace) - before;
      const { revision } = store.store.activeRef('module-state', options.rootId);
      const dir = dirname(ModuleStore.rootFile(workspace, options.rootId));
      const snapshot = join(dir, 'objects', 'module-state', options.rootId, `${revision}.json`);
      console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, run,
        callsCount: record.moduleCalls.length, deliveriesCount: record.deliveries.length,
        interactionsCount: record.interactions.length, rootStateBytes, snapshotBytes: (await stat(snapshot)).size,
        journalGrowthBytes, validationMs: validated - start, saveMs: saved - validated }));
    }
  } finally { await store.close(); }
  const reopened = await ModuleStore.open(options);
  try {
    assert.equal(reopened.record.moduleCalls.length, count);
    assert.equal(sha256(reopened.record), sha256(store.record));
  } finally { await reopened.close(); }
}

const parent = await realpath(tmpdir());
const prefix = 'slot-runtime-bench-';
for (const count of sizes) {
  const workspace = await mkdtemp(join(parent, prefix));
  try { await measure(workspace, count); }
  finally {
    assert.equal(await realpath(workspace), workspace);
    assert.equal(dirname(workspace), parent);
    assert.ok(basename(workspace).startsWith(prefix));
    await rm(workspace, { recursive: true });
  }
}

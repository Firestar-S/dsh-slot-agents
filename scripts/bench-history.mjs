import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { canonical, sha256 } from '../src/store/canonical.js';
import { ModuleStore } from '../src/runtime/module-store.js';
import { ModuleInstances } from '../src/runtime/module-instances.js';
import { NativeLedger } from '../src/runtime/native-ledger.js';
import { createSupervisedModuleSpec } from '../src/module/spec.js';

const count = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(count) || count < 1 || count > 10000) throw new Error('Usage: node scripts/bench-history.mjs [1..10000]');

class Anchor {
  constructor() { this.values = new Map(); }
  async read(id) { return structuredClone(this.values.get(id) ?? null); }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
}
async function treeBytes(dir) {
  let total = 0;
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    total += entry.isDirectory() ? await treeBytes(path) : (await stat(path)).size;
  }
  return total;
}
const workspace = await mkdtemp(join(tmpdir(), 'slot-history-bench-'));
let store;
try {
  const anchor = new Anchor();
  store = await ModuleStore.initialize({ workspace, rootId: 'bench-history', key: 'a'.repeat(64), anchor, module: createSupervisedModuleSpec() });
  const record = store.record;
  record.taskContext = { version: 1, tasks: [], turns: [], messages: {}, pending: [] };
  record.sessions.push({ id: 'seat-1', role: 'Supervisor', instanceId: '', ownerId: 'root', position: 'supervisor' });
  const registry = new ModuleInstances(record);
  const ledger = new NativeLedger(record);
  await ledger.registerActor({ id: 'root', role: 'Coordinator' });
  await ledger.registerActor({ id: 'worker', role: 'Supervisor' });
  const instance = registry.instantiate({ ownerId: 'root', alias: 'team', module: record.module });
  record.sessions[0].instanceId = instance.id;
  for (let i = 0; i < count; i++) {
    const call = registry.beginCall(instance.id, 'root', { objective: `Inspect ${i}` });
    const task = await ledger.createTask('root', { id: `task-${i}`, definition: {
      target: { role: 'Supervisor' }, objective: `Inspect ${i}`, context: { callId: call.id, instanceId: instance.id, contractHash: call.contractHash }, constraints: [], acceptance: [],
    } });
    const token = value => ({ revision: value.revision, hash: value.hash });
    registry.bindTask(call.id, task.id);
    await ledger.bindTarget('root', task.id, 'worker');
    await ledger.dispatch('root', task.id, token(task));
    await ledger.start('worker', task.id, token(task));
    await ledger.complete('worker', task.id, { ...token(task), result: { summary: `History ${i}`, outputs: {}, evidence: [], artifacts: [] } });
    registry.transition(call.id, 'root', 'running');
    registry.complete(call.id, { summary: `History ${i}` });
    registry.accept(call.id, 'root', 'accept', 'benchmark');
    record.deliveries.push({ id: `delivery-${i}`, sessionId: 'seat-1', callId: call.id, state: 'acknowledged',
      assignment: { callId: call.id, taskId: task.id }, envelope: { header: { callId: call.id }, payload: { text: 'historical handoff' } }, payload: { text: 'historical handoff' } });
    record.interactions.push({ header: { callId: call.id, rootId: record.rootId, kind: 'call', interactionId: `interaction-${i}` }, payload: { text: 'historical handoff' } });
    record.taskContext.tasks.push({ id: `user-${i}`, state: 'archived', createdAt: i + 1, callIds: [call.id], instanceIds: [instance.id] });
  }
  const hotBytesBefore = Buffer.byteLength(canonical(record));
  const saveStart = performance.now();
  await store.save(record, { cool: true, busy: [] });
  const saveMs = performance.now() - saveStart;
  const hotBytesAfter = Buffer.byteLength(canonical(record));
  const packs = Object.keys(record.history?.packs ?? {});
  const diskBytes = await treeBytes(workspace);
  const firstCall = record.moduleCalls[0];
  await store.close();
  const reopenStart = performance.now();
  const reopened = await ModuleStore.open({ workspace, rootId: 'bench-history', key: 'a'.repeat(64), anchor });
  const reopenMs = performance.now() - reopenStart;
  const readStart = performance.now();
  const rows = await reopened.readHistory([firstCall.id]);
  const readMs = performance.now() - readStart;
  console.log(JSON.stringify({ calls: count, hotBytesBefore, hotBytesAfter, packs: packs.length, diskBytes,
    saveMs, reopenMs, readOneCallMs: readMs, readTasks: rows.get(firstCall.id)?.tasks.length ?? 0 }));
  await reopened.close();
} finally {
  await store?.close();
  await rm(workspace, { recursive: true, force: true });
}

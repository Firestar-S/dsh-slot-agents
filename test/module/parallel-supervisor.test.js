import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { defaultRootModule } from '../../src/plugin.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

async function harness(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'module-parallel-'));
  const values = new Map();
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const make = options => ({ agent: { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (agent, options) => ({ agent, options, async dispose() {} }), createRole: make, resumeRole: make, async followup() {}, async dispose() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace } } };
  const ctx = { on() { return () => {}; }, agents: { get: id => id === agent.id ? agent : undefined }, get: () => ({}) };
  const runtime = new ModuleRuntime(ctx, { adapter, roots: { initialize: (rootId, _a, module) => ModuleStore.initialize({ workspace, rootId, key: 'f'.repeat(64), anchor, module }) } });
  t.after(async () => { await runtime.dispose(); await rm(workspace, { recursive: true, force: true }); });
  await runtime.initialize(agent, defaultRootModule());
  return { runtime, root: runtime.root('root') };
}

async function staffed(runtime, root, limits) {
  const module = createSupervisedModuleSpec({ id: 'team', tools: { allow: [], deny: [] } });
  module.limits = { ...module.limits, ...limits };
  const instance = root.registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'team', module, moduleRef: null, bindings: {} });
  const reviewer = await runtime.createRole(root, { role: 'Reviewer', ownerId: 'root', instanceId: instance.id, position: 'reviewer' });
  const provisioner = await runtime.createRole(root, { role: 'Provisioner', ownerId: 'root', instanceId: instance.id, position: 'provisioner' });
  const shared = await runtime.createRole(root, { role: 'Supervisor', ownerId: 'root', instanceId: instance.id, position: 'supervisor', reviewerId: reviewer.id, provisionerId: provisioner.id });
  const call = (objective) => root.registry.beginCall(instance.id, 'root', { objective, inputs: {} });
  return { instance, reviewer, provisioner, shared, call };
}

test('one project group uses exactly one top-level Supervisor; parallel work must be promoted to a new group', { timeout: 10000 }, async t => {
  const h = await harness(t), { instance, shared, call } = await staffed(h.runtime, h.root, { maxSubordinates: 2 });
  const first = call('First'), second = call('Second');
  assert.equal(await h.runtime.supervisorFor(h.root, first), shared, 'idle shared Supervisor serves the first call');
  shared.busy = true;
  await assert.rejects(h.runtime.supervisorFor(h.root, second), /Supervisor is busy|promote/);
  assert.equal(h.root.record.sessions.filter(session => session.role === 'Supervisor' && session.instanceId === instance.id).length, 1, 'no call-scoped Supervisor is created');
});

test('a busy group queues the next call instead of starting a second active call', { timeout: 10000 }, async t => {
  const h = await harness(t), { instance, call } = await staffed(h.runtime, h.root, { maxSubordinates: 2 });
  const first = call('First'), second = call('Second');
  assert.equal(first.status, 'validating');
  assert.equal(second.status, 'queued');
  const live = h.root.registry.instance(instance.id);
  assert.deepEqual(live.activeCallIds, [first.id]);
  assert.deepEqual(live.queuedCallIds, [second.id]);
});

test('a finishing Supervisor does not strand a FIFO call in validating', async t => {
  const { runtime, root } = await harness(t);
  const { instance, shared, call } = await staffed(runtime, root, {});
  const first = call('First');
  const second = await runtime.call(root, root.coordinator, { instanceId: instance.id, objective: 'Second' });
  root.registry.transition(first.id, root.id, 'failed');
  shared.busy = true;
  await runtime.drainQueuedCalls(root);
  assert.equal(root.registry.callRecord(second.callId).status, 'queued');
  assert.deepEqual(root.registry.instance(instance.id).queuedCallIds, [second.callId]);
  shared.busy = false;
  await runtime.drainQueuedCalls(root);
  assert.equal(root.registry.callRecord(second.callId).status, 'running');
  assert.equal(root.registry.validate(), true);
});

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
  const workspace = await mkdtemp(join(tmpdir(), 'module-supervision-'));
  const values = new Map(), followups = [];
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const make = options => ({ agent: { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (agent, options) => ({ agent, options, async dispose() {} }), createRole: make, resumeRole: make,
    async followup(row, text) { followups.push({ id: row.agent.id, text }); }, async dispose() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace } } };
  const ctx = { on() { return () => {}; }, agents: { get: id => id === agent.id ? agent : undefined }, get: () => ({}) };
  const runtime = new ModuleRuntime(ctx, { adapter, roots: { initialize: (rootId, _a, module) => ModuleStore.initialize({ workspace, rootId, key: 'd'.repeat(64), anchor, module }) } });
  t.after(async () => { await runtime.dispose(); await rm(workspace, { recursive: true, force: true }); });
  await runtime.initialize(agent, defaultRootModule());
  return { runtime, root: runtime.root('root'), followups, workspace };
}

function instanceWithCall(root) {
  const instance = root.registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'worker', module: createSupervisedModuleSpec({ id: 'child' }), moduleRef: null, bindings: {} });
  const call = root.registry.beginCall(instance.id, 'root', { objective: 'Long task', inputs: {} });
  root.registry.transition(call.id, 'root', 'running');
  return { instance, call };
}

test('supervision tick pauses stalled running calls without cancelling or replaying', { timeout: 10000 }, async t => {
  const h = await harness(t), { instance, call } = instanceWithCall(h.root);
  h.root.monitor = { inspect: () => [{ callId: call.id, stall: true, incomplete: false, lastObservedAt: 1, automaticCancellation: false }] };
  const result = await h.runtime.tick('root');
  assert.deepEqual(result.paused, [{ callId: call.id, instanceId: instance.id }]);
  const paused = h.root.registry.callRecord(call.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.stall.automaticCancellation, false);
  assert.equal(h.root.registry.instance(instance.id).status, 'busy', 'paused call still owns the serial seat');
  assert.equal(h.followups.filter(item => JSON.parse(item.text).purpose === 'call-stalled').length, 1);
  assert.match(h.followups.at(-1).text, /paused after no observed/i);
  // Resuming is an ordinary explicit action; the tick never re-dispatches by itself.
  h.root.registry.transition(call.id, 'root', 'running');
  assert.equal((await h.runtime.tick('root')).paused.length, 1, 'a resumed call that stays silent is paused again');
});

test('supervision tick reports context pressure and never rewrites governance sessions', { timeout: 10000 }, async t => {
  const h = await harness(t), { instance } = instanceWithCall(h.root);
  h.root.registry.transition(h.root.registry.instance(instance.id).activeCallIds[0], 'root', 'failed');
  const descriptor = { id: 'sess-reviewer', role: 'Reviewer', ownerId: 'root', supervisorId: 'root', instanceId: instance.id, position: 'reviewer' };
  h.root.record.sessions.push(descriptor);
  h.runtime.members.set(descriptor.id, { ...descriptor, rootId: 'root', busy: false, submitted: false, assignment: null,
    row: { agent: { session: { snapshotEvents: () => new Array(500).fill({}) } }, async dispose() {} } });
  const result = await h.runtime.tick('root');
  assert.equal(result.contextPressure.length, 1);
  assert.equal(h.root.registry.instance(instance.id).contextPressure.over, true);
  assert.equal(h.root.registry.instance(instance.id).contextPressure.limit, 400);
  assert.match(h.followups.at(-1).text, /clean context/);
  assert.equal(h.runtime.members.get('sess-reviewer').row.agent.session.snapshotEvents().length, 500, 'session is not silently pruned');
  assert.equal(h.runtime.status('root').instances.find(item => item.id === instance.id).contextPressure.over, true);
  // Repeated ticks do not spam identical advice.
  await h.runtime.tick('root');
  assert.equal(h.followups.filter(item => JSON.parse(item.text).purpose === 'context-pressure').length, 1);
});

test('supervision tick announces a paused root once and never mutates its calls', { timeout: 10000 }, async t => {
  const h = await harness(t), { instance } = instanceWithCall(h.root);
  h.root.record.paused = true; h.root.record.pauseReason = 'manual';
  const first = await h.runtime.tick('root');
  assert.equal(first.skipped, 'not-live-disabled-or-paused');
  assert.equal(first.notified, true);
  const paused = h.followups.filter(item => JSON.parse(item.text).purpose === 'root-paused');
  assert.equal(paused.length, 1, 'a pause is reported instead of failing silent');
  assert.match(paused.at(-1).text, /inspect_recovery/);
  assert.equal(h.root.registry.instance(instance.id).status, 'busy', 'a paused root still runs no registry work');
  assert.equal((await h.runtime.tick('root')).notified, false, 'the same pause reason is announced only once');
  assert.equal(h.followups.filter(item => JSON.parse(item.text).purpose === 'root-paused').length, 1);
  h.root.record.paused = false; h.root.record.enabled = false;
  assert.equal((await h.runtime.tick('root')).skipped, 'not-live-disabled-or-paused');
  assert.equal(h.followups.filter(item => JSON.parse(item.text).purpose === 'root-paused').length, 1, 'a disabled root is not announced');
});

test('supervision tick retires a creating instance whose provisioning can no longer arrive', { timeout: 10000 }, async t => {
  const h = await harness(t);
  const module = createSupervisedModuleSpec({ id: 'orphan-child' });
  const instance = h.root.registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'orphan', module, moduleRef: null, bindings: {} });
  h.root.registry.instance(instance.id).status = 'creating';
  h.root.registry.instance(instance.id).createdAt = Date.now() - 10 * 60 * 1000;
  const result = await h.runtime.tick('root');
  assert.deepEqual(result.stranded, [{ instanceId: instance.id, alias: 'orphan' }]);
  assert.equal(h.root.registry.instance(instance.id).status, 'retired', 'a half-built instance is retired instead of waiting forever');
  assert.match(h.followups.at(-1).text, /instance-failed|provisionFailed|Provisioning stalled/);
});

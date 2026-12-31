import test from 'node:test';
import assert from 'node:assert/strict';
import { GroupService } from '../../src/runtime/group-service.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { conversation, drain, mockAdapter } from '../support/conversation.js';

function fixture() {
  const task = { id: 'cold', state: 'active', memory: 'cold', callIds: ['result'], instanceIds: [] };
  const state = { tasks: [task] };
  const call = { id: 'result', ownerId: 'root', instanceId: 'team', status: 'succeeded', acceptance: 'pending', result: { summary: 'Ready' } };
  const child = { id: 'child', ownerId: 'supervisor', ownerGroupId: 'team', status: 'idle' };
  const record = {
    moduleInstances: [{ id: 'team', ownerId: 'root', status: 'idle' }, child], moduleCalls: [call],
    sessions: [{ id: 'worker', instanceId: 'child' }], deliveries: [], requests: [], notifications: [],
  };
  const saved = structuredClone(record), root = { id: 'root', record, agent: { status: 'idle' }, store: { record: saved }, context: { state } };
  const members = new Map([['worker', { busy: false }]]), groups = new GroupService({ members });
  const disposed = [];
  groups.dispose = async (_, __, id) => { disposed.push(id); };
  return { task, state, call, child, record, saved, members, disposed, retire: () => groups.retireCompleted(root) };
}

test('cold is sufficient without an additional idle timer, but warm, hot and legacy active references keep the tree', async () => {
  const f = fixture();
  f.members.get('worker').contextResetPending = true;
  f.record.requests.push({ id: 'r', status: 'escalated', ownerCallId: 'result' }, { status: 'resolved', escalatedFrom: 'r' });
  assert.deepEqual((await f.retire()).retired, ['team']);
  assert.equal(f.task.state, 'active');
  assert.equal(f.call.acceptance, 'pending');
  for (const memory of ['hot', 'warm', undefined]) {
    const h = fixture();
    h.state.tasks.push({ id: 'other', state: 'active', memory, instanceIds: ['child'] });
    assert.deepEqual((await h.retire()).retired, []);
    h.state.tasks[1].instanceIds = [];
    h.state.tasks[1].callIds = ['result'];
    assert.deepEqual((await h.retire()).retired, []);
  }
});

test('stale cold markers cannot release an unsettled group or partially dispose its children', async () => {
  for (const [name, change] of Object.entries({
    paused: h => { h.task.control = { pausedAt: 1 }; },
    provisional: h => { h.task.provisional = true; },
    openTurn: h => { h.state.turns = [{ taskIds: ['cold'], ended: false }]; },
    relay: h => { h.state.pendingMessages = ['msg']; h.state.messages = { msg: ['cold'] }; },
    missing: h => { h.saved.moduleCalls = []; },
    changed: h => { h.call.result.summary = 'not yet saved'; },
    outbox: h => h.record.notifications.push({ callId: 'result', state: 'pending' }),
    uncheckpointed: h => h.saved.notifications.push({ callId: 'result', state: 'pending' }),
    indeterminate: h => { h.call.status = 'indeterminate'; },
    rejected: h => { h.call.acceptance = 'rejected'; },
    pendingChild: h => { h.call.ownerId = 'supervisor'; },
    pendingPromotion: h => { h.child.pendingCall = { oldCallId: 'result' }; },
    queue: h => { h.child.queuedCallIds = ['queued']; },
    running: h => h.record.moduleCalls.push({ id: 'busy', instanceId: 'child', status: 'running' }),
    reviewer: h => { h.members.get('worker').busy = true; },
    delivery: h => h.record.deliveries.push({ state: 'unconfirmed', sessionId: 'worker' }),
    target: h => h.record.deliveries.push({ state: 'queued', assignment: { targetCallId: 'result' } }),
    request: h => h.record.requests.push({ status: 'open', from: 'worker' }),
    escalated: h => h.record.requests.push({ status: 'escalated', ownerCallId: 'result' }),
    clerk: h => { h.record.queries = [{ status: 'searching', taskIds: ['cold'] }]; },
    resume: h => { h.record.queries = [{ status: 'running', resume: { instanceId: 'child' } }]; },
  })) {
    const h = fixture(); change(h);
    assert.deepEqual((await h.retire()).retired, [], name);
    assert.deepEqual(h.disposed, [], name);
  }
});

test('a cancelled promotion needs its successful persisted replacement before either group retires', async () => {
  const h = fixture();
  h.record.moduleInstances.push({ id: 'original', ownerId: 'root', status: 'idle' });
  const source = { id: 'old', instanceId: 'original', status: 'cancelled', promotion: { instanceId: 'team', callId: 'result' } };
  h.task.callIds.push(source.id);
  h.record.moduleCalls.push(source); h.saved.moduleCalls.push(structuredClone(source));
  h.call.status = 'running';
  assert.deepEqual((await h.retire()).retired, []);
  h.call.status = 'succeeded';
  assert.deepEqual((await h.retire()).retired, ['team', 'original']);
});

test('a retired cold team keeps pending results through runtime restore, human confirmation and reactivation', async t => {
  const c = await conversation(t, { seed: false });
  const { agent, library, workspace, anchor } = c;
  const { id, revision, hash } = await library.put('modules', {
    format: 'slot-agents/module', version: 1, id: 'cold-leaf', entry: 'worker',
    interface: { inputs: {}, outputs: {} }, positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] } } },
  });
  const task = { id: 'cold', state: 'active', instanceIds: [], callIds: [], createdAt: 1 };
  c.root.context.state.tasks.push(task);
  c.root.context.state.turns.push({ id: 1, taskIds: [task.id], seqs: [], ended: false });
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: { id, revision, hash }, alias: 'cold-team' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const { callId } = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Report' });
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'preserved' }, { instanceId });
  c.root.context.state.turns[0].ended = true;
  await c.runtime.refreshMemory(c.root, { now: Date.now() + 25 * 3600000 });
  assert.equal(task.memory, 'cold');
  assert.deepEqual((await c.runtime.tick(c.root.id)).retired, [instanceId]);
  await c.runtime.save(c.root, { cool: true });
  await c.runtime.dispose();
  const adapter = mockAdapter();
  const runtime = new ModuleRuntime(c.runtime.ctx, { adapter, library: () => library,
    roots: { open: rootId => ModuleStore.discover({ workspace, rootId, anchor }) } });
  try {
    await runtime.initialize(agent, null, { restore: true });
    await drain(runtime);
    const root = runtime.root('root');
    assert.equal(adapter.messages.length, 0, 'no replay of the accepted notification or business call');
    await confirmAndResume(runtime, root, task, callId, instanceId);
  } finally { await runtime.dispose(); }
});

async function confirmAndResume(runtime, root, task, callId, instanceId) {
  const agent = root.agent;
  const persisted = root.store.record;
  assert.equal(persisted.moduleCalls[0].acceptance, 'pending');
  assert.equal(persisted.moduleCalls[0].result.summary, 'preserved');
  assert.equal(persisted.moduleInstances[0].status, 'retired');
  assert.equal(persisted.taskContext.tasks[0].state, 'active');
  agent.runMaintenance = fn => fn();
  runtime.ctx.sessionQuery = { readSurface: () => ({ events: [], capturedThroughSeq: -1 }) };
  const preview = await runtime.taskArchivePreview(root.id, task.id);
  const confirmed = await runtime.confirmTask(root.id, { taskId: task.id, expectedHash: preview.fingerprint }, agent);
  assert.deepEqual(confirmed.acceptedCallIds, [callId]);
  assert.equal(root.store.record.moduleCalls[0].acceptance, 'accepted');
  assert.equal(root.registry.instance(instanceId).status, 'retired');
  root.context.state.tasks.push({ id: 'next', state: 'active', memory: 'warm', callIds: [], instanceIds: [] });
  root.context.state.turns.push({ id: 2, taskIds: ['next'], seqs: [], ended: false });
  const resumed = await runtime.groups.reactivate(root, root.coordinator, { instanceId, reason: 'continue' });
  assert.equal(resumed.status, 'idle');
  assert.deepEqual((await runtime.retireCompletedTaskGroups(root)).retired, []);
  assert.equal(root.registry.instance(instanceId).status, 'idle');
}

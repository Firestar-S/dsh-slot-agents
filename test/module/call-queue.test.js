import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation, drain } from '../support/conversation.js';
import { dashboardReadModel } from '../../src/dashboard/read-model.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { pauseTask, resumeTask, previewCancel, cancelTask } from '../../src/runtime/task-control.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const leaf = (id = 'queue-leaf', limits = {}) => ({
  format: 'slot-agents/module', version: 1, id, entry: 'worker',
  interface: { inputs: {}, outputs: {} },
  positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] } } },
  ...(Object.keys(limits).length ? { limits } : {}),
});

async function setup(t, limits) {
  const c = await conversation(t);
  const entry = await c.library.put('modules', leaf('queue-leaf', limits));
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'queue' });
  await c.invoke('Provisioner', 'fulfill_provision');
  return { c, instanceId: created.instanceId };
}

async function begin(c, instanceId, objective) {
  return c.invoke('Coordinator', 'call_module', { instanceId, objective });
}

async function finish(c, instanceId) {
  const callId = c.root.registry.instance(instanceId).activeCallIds[0];
  const call = c.root.registry.callRecord(callId);
  const member = c.runtime.members.get(call.assignments?.filter(item => item.operation === 'work').at(-1)?.witnessSessionId ?? call.witnessSessionId);
  const entry = member?.row?.options?.tools?.find(tool => tool.name === 'submit_result');
  assert.ok(member && entry, 'active call has a live witness seat');
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'done' }, { instanceId, toolRef: { member, entry } });
  return call;
}

test('busy serial instance queues calls and drains them in FIFO order', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  const first = await begin(c, instanceId, 'first');
  assert.equal(first.status, 'running');
  const second = await begin(c, instanceId, 'second');
  const third = await begin(c, instanceId, 'third');
  assert.equal(second.status, 'queued');
  assert.equal(second.position, 1);
  assert.equal(third.status, 'queued');
  assert.equal(third.position, 2);
  assert.deepEqual(c.root.registry.instance(instanceId).activeCallIds, [first.callId]);
  assert.deepEqual(c.root.registry.instance(instanceId).queuedCallIds, [second.callId, third.callId]);

  await finish(c, instanceId);
  assert.equal(c.root.registry.callRecord(first.callId).status, 'succeeded');
  assert.equal(c.root.registry.callRecord(second.callId).status, 'running');
  assert.equal(c.root.registry.callRecord(third.callId).status, 'queued');
  assert.deepEqual(c.root.registry.instance(instanceId).activeCallIds, [second.callId]);
  assert.deepEqual(c.root.registry.instance(instanceId).queuedCallIds, [third.callId]);

  await finish(c, instanceId);
  assert.equal(c.root.registry.callRecord(second.callId).status, 'succeeded');
  assert.equal(c.root.registry.callRecord(third.callId).status, 'running');
  assert.deepEqual(c.root.registry.instance(instanceId).activeCallIds, [third.callId]);
  assert.deepEqual(c.root.registry.instance(instanceId).queuedCallIds, []);
});

test('promote_queued_call spawns a fresh full project group and cancels the old queued call', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.put('modules', createSupervisedModuleSpec({ id: 'promote-team' }));
  const task = { id: 'task-promote', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [] };
  c.root.context.state.tasks.push(task);
  c.root.context.state.turns.push({ id: 'promote-turn', taskIds: [task.id], seqs: [], ended: false });
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'team' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const first = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'First' });
  assert.equal(first.status, 'running');
  const second = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Second' });
  assert.equal(second.status, 'queued');

  const promoted = await c.invoke('Coordinator', 'promote_queued_call', { callId: second.callId, reason: 'user chose a separate project group' });
  assert.equal(promoted.status, 'spawning');
  assert.notEqual(promoted.instanceId, created.instanceId);
  assert.equal(promoted.alias, 'team-p');

  await c.invoke('Provisioner', 'fulfill_provision');
  await drain(c.runtime);
  const oldCall = c.root.registry.callRecord(second.callId);
  assert.equal(oldCall.status, 'cancelled', 'the queued call is replaced, not run on the old group');
  const newInstance = c.root.registry.instance(promoted.instanceId);
  assert.equal(newInstance.alias, 'team-p');
  assert.equal(newInstance.status, 'busy');
  const newCall = c.root.registry.callRecord(oldCall.promotion.callId);
  assert.equal(newCall.instanceId, newInstance.id);
  assert.equal(newCall.status, 'running');
  assert.equal(c.runtime.instanceSessions(c.root, created.instanceId).filter(member => member.role === 'Supervisor').length, 1, 'old group keeps exactly one Supervisor');
  assert.equal(c.runtime.instanceSessions(c.root, newInstance.id).filter(member => member.role === 'Supervisor').length, 1, 'new group has exactly one Supervisor');
  assert.equal(c.runtime.instanceSessions(c.root, newInstance.id).filter(member => member.role === 'Reviewer').length, 1);
  assert.equal(c.runtime.instanceSessions(c.root, newInstance.id).filter(member => member.role === 'Provisioner').length, 1);
  assert.ok(task.instanceIds.includes(newInstance.id), 'the new group stays attached to the same user task');
  assert.ok(task.callIds.includes(newCall.id), 'the new call stays attached to the same user task');
});

test('promotion fails atomically when the new project-group alias is unavailable', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.put('modules', createSupervisedModuleSpec({ id: 'promote-conflict' }));
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'team' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'First' });
  const second = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Second' });
  await assert.rejects(c.invoke('Coordinator', 'promote_queued_call', { callId: second.callId, alias: 'team' }), /alias/);
  assert.equal(c.root.registry.callRecord(second.callId).status, 'queued');
  assert.equal(c.root.registry.callRecord(second.callId).promotion, undefined);
  assert.equal(c.root.record.moduleInstances.length, 1);
});

test('pausing a task holds its queued calls while in-flight work continues, and resume drains them', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  const task = { id: 'task-hold', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [] };
  c.root.context.state.tasks.push(task);
  c.root.context.state.turns.push({ id: 'hold-turn', taskIds: [task.id], seqs: [], ended: false });
  const first = await begin(c, instanceId, 'first');
  const second = await begin(c, instanceId, 'second');
  assert.equal(first.status, 'running'); assert.equal(second.status, 'queued');
  assert.deepEqual([...task.callIds].sort(), [first.callId, second.callId].sort());

  await pauseTask(c.runtime, 'root', { taskId: task.id, reason: 'hold' }, c.agent);
  await c.reject('Coordinator', 'call_module', { instanceId, objective: 'third' }, /paused/);
  await c.reject('Coordinator', 'promote_queued_call', { callId: second.callId }, /paused/);

  await finish(c, instanceId);
  assert.equal(c.root.registry.callRecord(first.callId).status, 'succeeded');
  assert.equal(c.root.registry.callRecord(second.callId).status, 'queued', 'held call does not start while paused');
  assert.deepEqual(c.root.registry.instance(instanceId).queuedCallIds, [second.callId]);

  await resumeTask(c.runtime, 'root', { taskId: task.id }, c.agent);
  await c.runtime.kick(c.root); await drain(c.runtime);
  assert.equal(c.root.registry.callRecord(second.callId).status, 'running');
  await finish(c, instanceId);
  assert.equal(c.root.registry.callRecord(second.callId).status, 'succeeded');
});

test('a mixed turn does not attach new Coordinator work to the paused task', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  const paused = { id: 'task-mixed-paused', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [], control: { pausedAt: 5 } };
  const active = { id: 'task-mixed-active', state: 'active', provisional: false, createdAt: 2, callIds: [], instanceIds: [] };
  c.root.context.state.tasks.push(paused, active);
  c.root.context.state.turns.push({ id: 'mixed-turn', taskIds: [paused.id, active.id], seqs: [], ended: false });
  const call = await begin(c, instanceId, 'serve the active task only');
  assert.deepEqual(c.root.context.forCall(call.callId), [active.id]);
  assert.deepEqual(active.callIds, [call.callId]);
  assert.deepEqual(paused.callIds, []);
});

test('cancelling a task cancels all of its queued calls without starting them and leaves in-flight work', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  const task = { id: 'task-cancel-group', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [] };
  c.root.context.state.tasks.push(task);
  c.root.context.state.turns.push({ id: 'cancel-group-turn', taskIds: [task.id], seqs: [], ended: false });
  const first = await begin(c, instanceId, 'first');
  const second = await begin(c, instanceId, 'second');
  const third = await begin(c, instanceId, 'third');
  assert.equal(second.status, 'queued'); assert.equal(third.status, 'queued');
  const preview = await previewCancel(c.runtime, 'root', { taskId: task.id }, c.agent);
  assert.deepEqual(preview.cancelable.map(item => item.id).sort(), [second.callId, third.callId].sort());
  assert.deepEqual(preview.inFlight.map(item => item.id), [first.callId]);
  const result = await cancelTask(c.runtime, 'root', { taskId: task.id, expectedHash: preview.fingerprint, reason: 'stop group' }, c.agent);
  assert.deepEqual(result.cancelledCallIds.sort(), [second.callId, third.callId].sort());
  assert.equal(c.root.registry.callRecord(first.callId).status, 'running');
  assert.equal(c.root.registry.callRecord(second.callId).status, 'cancelled');
  assert.equal(c.root.registry.callRecord(third.callId).status, 'cancelled');
  assert.deepEqual(c.root.registry.instance(instanceId).queuedCallIds, []);
  assert.deepEqual(result.inFlightCallIds, [first.callId]);
});

test('a queued call can be cancelled without touching the active call', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  const first = await begin(c, instanceId, 'first');
  const second = await begin(c, instanceId, 'second');
  const tasks = c.root.ledger.listTasks().filter(task => task.definition.context?.callId === second.callId);
  assert.equal(tasks.length, 1);
  const cancelled = await c.invoke('Coordinator', 'cancel_call', { callId: second.callId, reason: 'not needed' });
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(c.root.registry.callRecord(second.callId).status, 'cancelled');
  assert.deepEqual(c.root.registry.instance(instanceId).activeCallIds, [first.callId]);
  assert.deepEqual(c.root.registry.instance(instanceId).queuedCallIds, []);
  assert.equal(c.root.ledger.getTask(tasks[0].id).status, 'cancelled');
});

test('a supervised call report drains the next queued call', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.put('modules', createSupervisedModuleSpec({ id: 'queue-team' }));
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'team' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const first = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'First' });
  const worker = c.member('Agent', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Work' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const second = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Second' });
  assert.equal(second.status, 'queued');
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'first done' }, { instanceId });
  const workId = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workId;
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  await c.invoke('Supervisor', 'submit_report', { outputs: {}, summary: 'first report' }, { instanceId });
  assert.equal(c.root.registry.callRecord(first.callId).status, 'succeeded');
  assert.equal(c.root.registry.callRecord(second.callId).status, 'running');
  assert.deepEqual(c.root.registry.instance(instanceId).activeCallIds, [second.callId]);
  assert.equal(c.runtime.instanceSessions(c.root, instanceId).filter(member => member.role === 'Supervisor').length, 1);
});

test('dashboard projection exposes queue position and instance queued ids', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  await begin(c, instanceId, 'first');
  const second = await begin(c, instanceId, 'second');
  const state = await dashboardReadModel({ agents: { get: id => id === c.agent.id ? c.agent : undefined } }, c.runtime, c.root);
  const instance = state.instances.find(item => item.id === instanceId);
  assert.deepEqual(instance.queuedCallIds, [second.callId]);
  assert.equal(instance.status, 'busy');
  const queued = state.calls.find(call => call.id === second.callId);
  assert.equal(queued.status, 'queued');
  assert.equal(queued.queuePosition, 1);
});
test('dashboard projection marks paused tasks and the queued calls they hold', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  const task = { id: 'task-held-view', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [] };
  c.root.context.state.tasks.push(task);
  c.root.context.state.turns.push({ id: 'held-view-turn', taskIds: [task.id], seqs: [], ended: false });
  await begin(c, instanceId, 'first');
  const second = await begin(c, instanceId, 'second');
  await pauseTask(c.runtime, 'root', { taskId: task.id, reason: 'hold view' }, c.agent);
  const state = await dashboardReadModel({ agents: { get: id => id === c.agent.id ? c.agent : undefined } }, c.runtime, c.root);
  const projected = state.tasks.find(item => item.id === task.id);
  assert.equal(projected.paused, true); assert.equal(projected.cancelled, false);
  assert.deepEqual(projected.heldCallIds, [second.callId]);
  assert.equal(state.calls.find(call => call.id === second.callId).status, 'queued');
});

test('queued calls block retirement until they are cancelled or drained', { timeout: 20000 }, async t => {
  const { c, instanceId } = await setup(t);
  await begin(c, instanceId, 'first');
  await begin(c, instanceId, 'second');
  await assert.rejects(c.invoke('Coordinator', 'dispose_instance', { instanceId }), /queued|Settle|busy/i);
  assert.throws(() => c.root.registry.retire(instanceId, c.root.id), /queued|busy/i);
  assert.equal(c.root.registry.instance(instanceId).status, 'busy');
});

test('promotion of a queued call keeps instance-bound inputs on the new instance, not the call', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const module = {
    format: 'slot-agents/module', version: 1, id: 'bound-queue', entry: 'worker',
    interface: { inputs: {
      scope: { type: 'string', required: true, binding: 'instance' },
      question: { type: 'string', required: true, binding: 'call' },
    }, outputs: {} },
    positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] } } },
  };
  const entry = await c.library.put('modules', module);
  const task = { id: 'task-bound', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [] };
  c.root.context.state.tasks.push(task);
  c.root.context.state.turns.push({ id: 'bound-turn', taskIds: [task.id], seqs: [], ended: false });
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'bound', bindings: { scope: 'fixed' } });
  await c.invoke('Provisioner', 'fulfill_provision');
  const first = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'first', inputs: { question: 'one' } });
  assert.equal(first.status, 'running');
  const second = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'second', inputs: { question: 'two' } });
  assert.equal(second.status, 'queued');
  const promoted = await c.invoke('Coordinator', 'promote_queued_call', { callId: second.callId, reason: 'parallel' });
  assert.equal(promoted.status, 'spawning');
  assert.equal(promoted.alias, 'bound-p');
  await c.invoke('Provisioner', 'fulfill_provision');
  await drain(c.runtime);
  const oldCall = c.root.registry.callRecord(second.callId);
  assert.equal(oldCall.status, 'cancelled', 'the queued call is replaced, not run on the old group');
  const newCall = c.root.registry.callRecord(oldCall.promotion.callId);
  assert.equal(newCall.status, 'running');
  assert.equal(newCall.instanceId, promoted.instanceId);
  assert.equal(newCall.inputs.question.value, 'two');
  assert.equal(newCall.inputs.scope.value, 'fixed');
  assert.equal(c.root.registry.instance(promoted.instanceId).bindings.scope.kind, 'inline');
  assert.equal(c.root.registry.instance(promoted.instanceId).bindings.scope.value, 'fixed');
  assert.ok(task.instanceIds.includes(promoted.instanceId));
  assert.ok(task.callIds.includes(newCall.id));
});

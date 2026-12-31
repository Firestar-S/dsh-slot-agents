import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskContext } from '../../src/runtime/task-context.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

function routingRoot({ percent, tasks = [{ id: 'active-task', state: 'active', callIds: ['call-1'], instanceIds: ['instance-1'] }] }) {
  const record = { taskContext: { version: 1, tasks, turns: [{ id: 1, taskIds: ['active-task'], seqs: [], ended: true }], messages: {}, pending: [] } };
  const root = { id: 'root', record, context: new TaskContext(record) };
  const runtime = new ModuleRuntime({}, { adapter: { contextUsage: async () => ({ usedTokens: percent * 1000, contextWindow: 100000, percent }) } });
  return { runtime, root };
}

test('Coordinator context at or above 50% refuses new work but admits active-task continuation', async () => {
  const { runtime, root } = routingRoot({ percent: 50 });
  await assert.rejects(runtime.assertRoutingAdmitted(root, []), /ceiling 50%/);
  await assert.rejects(runtime.assertRoutingAdmitted(root, ['brand-new-task']), /ceiling 50%/);
  // Continuing the only active task stays available so the user can finish it.
  assert.equal((await runtime.assertRoutingAdmitted(root, ['active-task'])).percent, 50);
  assert.equal(runtime.routingCeiling(), 0.5);
});

test('ceiling is a hard boundary: 49% admits, 50% refuses', async () => {
  const low = routingRoot({ percent: 49 });
  assert.equal((await low.runtime.assertRoutingAdmitted(low.root, [])).percent, 49);
  const high = routingRoot({ percent: 51 });
  await assert.rejects(high.runtime.assertRoutingAdmitted(high.root, []), /ceiling 50%/);
});

test('archiving does not bypass pressure, and the same request is admitted when Host usage falls', async () => {
  const { runtime, root } = routingRoot({ percent: 50 });
  const request = ['new-task'];
  await assert.rejects(runtime.assertRoutingAdmitted(root, request), /ceiling 50%/);
  await assert.rejects(runtime.assertRoutingAdmitted(root, ['active-task', ...request]), /ceiling 50%/);
  const plan = root.context.plan({}, 'active-task', []);
  root.context.apply({}, plan, [], { turn: 2, step: 1 });
  assert.deepEqual(root.context.active(), []);
  await assert.rejects(runtime.assertRoutingAdmitted(root, ['active-task']), /ceiling 50%/);
  runtime.adapter.contextUsage = async () => ({ usedTokens: 49000, contextWindow: 100000, percent: 49 });
  assert.equal((await runtime.assertRoutingAdmitted(root, request)).percent, 49);
});

test('unmeasurable Host usage is reported as unknown rather than silently admitted', async () => {
  const { runtime, root } = routingRoot({ percent: 0 });
  runtime.adapter.contextUsage = async () => null;
  assert.deepEqual(await runtime.contextPressure(root), { known: false, percent: null });
});

test('actual token ratio wins over the rounded label and provisional cards are not continuations', async () => {
  const { runtime, root } = routingRoot({ percent: 50 });
  root.context.state.tasks.push({ id: 'fresh', provisional: true, state: 'active', callIds: [], instanceIds: [] });
  runtime.adapter.contextUsage = async () => ({ percent: 50, usedTokens: 49999, contextWindow: 100000 });
  await runtime.assertRoutingAdmitted(root, ['fresh']);
  runtime.adapter.contextUsage = async () => ({ percent: 50, usedTokens: 50000, contextWindow: 100000 });
  await assert.rejects(runtime.assertRoutingAdmitted(root, ['fresh']), /ceiling 50%/);
});

test('admission follows selected task, not archived links, provisional requests or another concurrent user turn', async t => {
  const c = await conversation(t, { seed: false });
  const { context } = c.root;
  const open = (turn) => {
    context.observe({ type: 'turn/start', data: { turn }, seq: turn * 2 });
    context.observe({ type: 'user/message', data: { id: `u${turn}`, role: 'user', source: { kind: 'user' } }, seq: turn * 2 + 1 });
    return context.current()[0];
  };
  const id = open(1);
  const module = createSupervisedModuleSpec({ id: 'parent' });
  module.limits.delegateSupervisor = true;
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module, alias: 'parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  context.state.tasks.push({ id: 'archived', state: 'archived', instanceIds: [instanceId], callIds: [] });
  c.adapter.contextUsage = async () => ({ percent: 70, usedTokens: 700, contextWindow: 1000 });
  const request = { instanceId, objective: 'continue' };
  open(2);
  await c.reject('Coordinator', 'call_module', request, /ceiling 50%/);
  await c.reject('Coordinator', 'instantiate_module', { module, alias: 'fresh' }, /ceiling 50%/);
  const { callId } = await c.invoke('Coordinator', 'call_module', { ...request, continuation: true });
  assert.deepEqual(context.forCall(callId), [id]);
  open(3);
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: createSupervisedModuleSpec(), alias: 'child' }, { instanceId });
  assert.deepEqual(context.forInstance(child.instanceId), [id]);
  await c.invoke('Coordinator', 'select_task', { taskId: id });
  const second = await c.invoke('Coordinator', 'instantiate_module', { module, alias: 'continuation' });
  assert.deepEqual(context.forInstance(second.instanceId), [id]);
  context.task(id).control = { pausedAt: Date.now() };
  await c.reject('Coordinator', 'retry_instantiation', { instanceId: second.instanceId }, /paused by the user/);
  delete context.task(id).control;
  await c.reject('Coordinator', 'retry_instantiation', { instanceId: second.instanceId }, /still pending/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskContext } from '../../src/runtime/task-context.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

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

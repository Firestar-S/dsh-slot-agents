import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { WorkPlanner } from '../../src/runtime/work-planner.js';
import { ReviewSettlement } from '../../src/runtime/review-settlement.js';
import { ResultService } from '../../src/runtime/result-service.js';

test('plan resolves the operation against current facade capabilities, not stale bound methods', async () => {
  const runtime = new ModuleRuntime({}, { adapter: {} });
  const instance = { id: 'group' };
  const call = { id: 'call', instanceId: instance.id };
  const root = { registry: { callRecord: () => call, instance: () => instance } };
  const member = { id: 'boss', assignment: { callId: call.id } };
  const seat = { id: 'seat', instanceId: instance.id, supervisorId: member.id, role: 'Agent' };
  runtime.members.set(seat.id, seat);
  const args = { operation: 'work', target: { agentId: seat.id }, input: { steps: ['Check'] } };
  runtime.planWork = (...received) => {
    assert.deepEqual(received, [root, member, call, instance, args, seat, args.input]);
    return 'substituted';
  };
  assert.equal(await runtime.plan(root, member, args), 'substituted');
  seat.supervisorId = 'another';
  await assert.rejects(runtime.plan(root, member, args), /must name a Agent seat/);
});

test('work admission and compact output validation need no Host or runtime', () => {
  const planner = new WorkPlanner({});
  const held = { operation: 'work', taskId: 'work', status: 'awaiting-work' };
  assert.equal(planner.pendingAcceptanceWork({ assignments: [held] }), held);
  assert.equal(planner.pendingAcceptanceWork({ assignments: [held] }, held.taskId), null);
  const results = new ResultService({});
  assert.deepEqual(results.executorOutputs({ result: { answer: 42 } }, { content: { type: 'object' } }), { content: { answer: 42 } });
});

test('approved provisioning routes only the target field appropriate to the operation', async () => {
  const root = { ledger: { getTask: id => ({ id, definition: { objective: 'Provision', context: {} } }) } };
  const target = { id: 'provisioner' };
  const deliveries = [];
  const settlement = new ReviewSettlement({
    roleMember: () => target,
    signedDelivery: (_root, _task, seat, assignment) => {
      assert.equal(seat, target);
      deliveries.push(assignment);
    },
  });
  const shared = { purpose: 'provision', instanceId: 'group', callId: 'call' };
  for (const operation of ['hire', 'release', 'instantiate']) {
    await settlement.settleApproved(root, { ...shared, operation, taskId: 'task', targetAgentId: 'agent', agentIds: ['old'], targetInstanceId: 'child' });
  }
  assert.deepEqual(deliveries, [
    { ...shared, targetAgentId: 'agent' },
    { ...shared, targetAgentIds: ['old'] },
    { ...shared, targetInstanceId: 'child' },
  ]);
});

test('verified report completion resolves a newly substituted commit port', async () => {
  const runtime = new ModuleRuntime({}, { adapter: {} });
  const member = { id: 'supervisor' };
  runtime.members.set(member.id, member);
  const args = { summary: 'verified' };
  const call = { id: 'call', taskId: 'call-task', pendingReport: { taskId: 'report-task', args } };
  const root = { registry: { callRecord: () => call }, ledger: { getTask: () => ({ boundAgentId: member.id }) } };
  runtime.commitReport = (...received) => {
    assert.deepEqual(received, [root, member, call, args]);
    return 'committed';
  };
  const approval = { operation: 'report', callId: call.id, taskId: 'report-task' };
  assert.equal(await runtime.settleApproved(root, approval), 'committed');
  await assert.rejects(runtime.settleApproved(root, approval), /No pending report/);
});

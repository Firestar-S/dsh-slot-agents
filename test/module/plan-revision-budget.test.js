import assert from 'node:assert/strict';
import test from 'node:test';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { ModuleStore } from '../../src/runtime/module-store.js';

const request = { type: 'plan-revision-budget', reason: 'Need a new plan for revised inputs' };
const blocked = { status: 'blocked', divergence: { expected: 'a fixture', observed: 'empty directory', impact: 'cannot verify',
  proposedAdjustment: 'create fixture', evidenceRefs: ['listing'] } };

async function start(c, limit, parent) {
  const module = createSupervisedModuleSpec({ id: parent ? 'child' : 'team' });
  module.limits = { maxPlanRevisions: limit, delegateSupervisor: true };
  const owner = parent ? 'Supervisor' : 'Coordinator';
  const { instanceId } = await c.invoke(owner, 'instantiate_module', { module, alias: module.id }, parent);
  if (parent) await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, parent);
  await c.invoke('Provisioner', 'fulfill_provision', {}, parent);
  const { callId } = await c.invoke(owner, 'call_module', { instanceId, objective: 'Check fixtures' }, parent);
  if (parent) await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, parent);
  return { instanceId, callId, agentId: c.member('Agent', instanceId).id };
}

const work = (scope, extra) => ({ operation: 'work', target: { agentId: scope.agentId }, input: { steps: ['Check fixtures'], ...extra } });
async function result(c, scope, args = blocked) {
  const { taskId } = await c.invoke('Supervisor', 'submit_plan', work(scope), scope);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, scope);
  await c.invoke('Agent', 'submit_result', args, scope);
  return taskId;
}

test('a revision grant preserves spent rounds and approval history, cannot be replayed or extended', async t => {
  const c = await conversation(t, { seed: false }), scope = await start(c, 1);
  const first = await result(c, scope);
  await c.reject('Supervisor', 'submit_request', request, /requires exhausted/, scope);
  await c.invoke('Supervisor', 'revise_work', { taskId: first, reason: 'change 1' }, scope);
  const second = await result(c, scope);
  const revise = { taskId: second, reason: 'change 2' };
  await c.reject('Supervisor', 'revise_work', revise, /plan-revision-budget/, scope);
  await c.reject('Supervisor', 'submit_request', { ...request, type: 'review-deadlock' }, /no exhausted review/, scope);
  const { requestId } = await c.invoke('Supervisor', 'submit_request', request, scope);
  const approval = { requestId, decision: 'approve' };
  await c.reject('Coordinator', 'resolve_request', { ...approval, decision: 'approve-maybe' }, /approve or reject/);
  const receipt = await c.invoke('Coordinator', 'resolve_request', approval);
  assert.equal(receipt.taskId, second);
  const response = c.member('Supervisor', scope.instanceId).row.messages.at(-1);
  assert.equal(response.decision, 'approve');
  assert.deepEqual(response.inputs, { type: request.type, taskId: second, planRevisions: 1, maxPlanRevisions: 2 });
  await c.reject('Coordinator', 'resolve_request', approval, /not addressed/);
  const call = c.root.registry.callRecord(scope.callId);
  assert.equal(call.planRevisions, 1);
  assert.equal(call.reviewGrants, undefined);
  assert.equal(call.reviewDeadlock, undefined);
  assert.equal(call.planRevisionGrant.requestId, requestId);
  const revised = await c.invoke('Supervisor', 'revise_work', revise, scope);
  assert.equal(revised.planRevisions, 2);
  assert.equal(revised.maxPlanRevisions, 2);
  const third = await result(c, scope);
  await c.reject('Supervisor', 'revise_work', { taskId: third, reason: 'change 3' }, /No further plan revision grants/, scope);
  await c.reject('Supervisor', 'submit_request', request, /already received/, scope);
  const inspected = await c.invoke('Coordinator', 'inspect_call', { callId: scope.callId });
  assert.equal(inspected.planRevisionGrant.approvedBy, c.root.id);
  assert.deepEqual(inspected.planHistory.map(item => item.taskId), [first, second]);
  assert.equal(c.root.registry.instance(scope.instanceId).module.limits.maxPlanRevisions, 1);
  await c.runtime.dispose();
  const store = await ModuleStore.open({ workspace: c.workspace, rootId: c.root.id, key: await c.anchor.key(), anchor: c.anchor });
  try {
    assert.deepEqual(store.record.moduleCalls.find(item => item.id === scope.callId).planRevisionGrant, inspected.planRevisionGrant);
    assert.equal(store.record.requests.find(item => item.id === requestId).decision, 'approve');
  } finally { await store.close(); }
});

test('zero configured revisions: approval targets a pending result, not unrelated work or review', async t => {
  const c = await conversation(t, { seed: false }), scope = await start(c, 0);
  await c.reject('Supervisor', 'submit_request', request, /pending or blocked/, scope);
  const taskId = await result(c, scope, { outputs: {}, summary: 'incomplete' });
  const replacement = work(scope, { replacingTaskId: taskId });
  await c.reject('Supervisor', 'submit_plan', replacement, /plan-revision-budget/, scope);
  const { requestId } = await c.invoke('Supervisor', 'submit_request', request, scope);
  await c.invoke('Coordinator', 'resolve_request', { requestId, decision: 'approve' });
  await c.reject('Supervisor', 'submit_plan', work(scope, { replacingTaskId: taskId, steps: [] }), /steps/, scope);
  const replaced = await c.invoke('Supervisor', 'submit_plan', replacement, scope);
  assert.equal(replaced.status, 'awaiting-review');
  assert.equal(c.root.registry.callRecord(scope.callId).planRevisions, 1);
  assert.equal(c.root.ledger.getTask(taskId).status, 'superseded');
  assert.equal(c.member('Agent', scope.instanceId).busy, false);
});

test('a child grant cannot move to changed work, or refund review rounds', async t => {
  const c = await conversation(t, { seed: false }), parent = await start(c, 1), scope = await start(c, 0, parent);
  const taskId = await result(c, scope);
  const { requestId } = await c.invoke('Supervisor', 'submit_request', request, scope);
  const pending = c.root.record.requests.find(r => r.id === requestId);
  const call = c.root.registry.callRecord(scope.callId);
  const grant = { requestId, decision: 'approve' };
  const approver = c.member('Supervisor', parent.instanceId);
  const stale = { ...pending, planRevision: { ...pending.planRevision, taskId: 'different-work' } };
  const { resolveRequest } = await import('../../src/runtime/request-service.js');
  await assert.rejects(resolveRequest({ ...c.runtime.requestPorts(c.root), requests: [stale] }, approver, grant), /Stale plan revision/);
  assert.equal(call.planRevisionGrant, undefined);
  assert.equal(stale.status, 'open');
  await c.invoke('Supervisor', 'resolve_request', grant, parent);
  assert.equal(call.planRevisionGrant.approvedBy, approver.id);
  assert.equal(c.root.registry.callRecord(parent.callId).rejections, undefined);
  assert.equal(c.member('Supervisor', scope.instanceId).row.messages.at(-1).inputs.taskId, taskId);
  const updated = await c.invoke('Supervisor', 'revise_work', { taskId, reason: 'Use actual data' }, scope);
  assert.equal(updated.planRevisions, 1);
});

test('a direct parent rejection closes only the child; no revival, impersonation or duplicate requests', async t => {
  const c = await conversation(t, { seed: false }), parent = await start(c, 1), scope = await start(c, 0, parent);
  await result(c, scope);
  const child = c.member('Supervisor', scope.instanceId);
  const { requestId } = await c.invoke('Supervisor', 'submit_request', request, { ...scope, end: false });
  await assert.rejects(c.runtime.submitRequest(c.root, child, request), /already open/);
  await c.afterTurn('Supervisor', scope.instanceId);
  const before = child.row.messages.length;
  const inputs = c.member('Supervisor', parent.instanceId).row.messages.at(-1).inputs;
  assert.equal(inputs.request.type, request.type);
  await c.reject('Coordinator', 'resolve_request', { requestId, decision: 'approve' }, /not addressed/);
  await c.invoke('Supervisor', 'resolve_request', { requestId, decision: 'reject', note: 'Stop here' }, parent);
  const call = c.root.registry.callRecord(scope.callId);
  assert.equal(call.status, 'cancelled');
  assert.equal(call.planRevisionGrant, undefined);
  assert.equal(child.row.messages.length, before);
  assert.equal(c.root.registry.callRecord(parent.callId).status, 'running');
  assert.equal(c.member('Supervisor', parent.instanceId).row.messages.at(-1).inputs.requestDecision.decision, 'reject');
  const denied = c.root.record.requests.find(r => r.id === requestId);
  assert.equal(denied.status, 'resolved');
  assert.equal(denied.note, 'Stop here');
  assert.equal(denied.resolvedBy, c.member('Supervisor', parent.instanceId).id);
});

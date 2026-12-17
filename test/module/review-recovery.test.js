import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const completed = { data: { reason: { kind: 'completed' } } };
const malformed = { data: { reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages stream: tool input is invalid JSON' } } } };

/** A parent team whose Supervisor may launch one reviewed leaf child call. */
async function parentWithLeafChild(c) {
  const parentModule = createSupervisedModuleSpec({ id: 'review-parent' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const leaf = await c.library.latest('modules', 'inspector');
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'review-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const parentId = parent.instanceId;
  const parentCall = await c.invoke('Coordinator', 'call_module', { instanceId: parentId, objective: 'Review one leaf child' });
  const created = await c.invoke('Supervisor', 'instantiate_module', { module: exact(leaf), alias: 'leaf' }, { instanceId: parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parentId });
  const launched = await c.invoke('Supervisor', 'call_children', {
    calls: [{ instanceId: created.instanceId, objective: 'Inspect the workspace', inputs: { scope: 'workspace' } }],
  }, { instanceId: parentId });
  return { parentId, parentCall, leafId: created.instanceId, childCallId: launched.calls[0].callId };
}

test('a malformed Reviewer handoff gets one submission-only retry instead of failing the child call', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, childCallId } = await parentWithLeafChild(c);
  const reviewer = c.member('Reviewer', parentId);
  assert.equal(reviewer.busy, true, 'the pre-review delivery is active');
  // A real review turn reads its assignment before the model emits the verdict.
  await c.invoke('Reviewer', 'inspect_assignment', {}, { instanceId: parentId, end: false });
  await c.runtime.afterTurn(reviewer, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a Reviewer serialization slip does not freeze the root');
  assert.equal(reviewer.submissionOnly, true, 'the Host locks business tools for the review retry');
  const retries = c.root.record.retries ?? [];
  assert.equal(retries.length, 1);
  assert.equal(retries[0].mode, 'submission-only');
  const retry = c.root.record.deliveries.filter(delivery => delivery.sessionId === reviewer.id && delivery.state === 'sent').at(-1);
  assert.match(retry.reminder, /submit_review/);
  assert.equal(c.root.registry.callRecord(childCallId).status, 'validating', 'the child call still waits for the retried verdict');
  // The retried verdict lands and the leaf child starts normally.
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  assert.equal(c.root.registry.callRecord(childCallId).status, 'running');
  assert.equal(reviewer.submissionOnly, false);
});

test('a repeated Reviewer handoff miss fails only that child call and returns it to the Supervisor', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, childCallId } = await parentWithLeafChild(c);
  const reviewer = c.member('Reviewer', parentId);
  await c.invoke('Reviewer', 'inspect_assignment', {}, { instanceId: parentId, end: false });
  await c.runtime.afterTurn(reviewer, malformed); await c.drain(c.runtime);
  await c.runtime.afterTurn(reviewer, completed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a failed pre-review never pauses the whole root');
  const child = c.root.registry.callRecord(childCallId);
  assert.equal(child.status, 'failed', 'the reviewed call does not dangle in validating');
  assert.equal(child.reviewFailure.reason, 'reviewer-failed');
  assert.equal(reviewer.submissionOnly, false);
  const supervisor = c.member('Supervisor', parentId);
  const handback = c.followups().filter(item => item.inputs?.reviewFailed).at(-1);
  assert.equal(handback.inputs.reviewFailed.failedChildCallId, childCallId);
  const call = c.root.registry.callRecord(childCallId);
  assert.equal(c.root.registry.instance(call.instanceId).status, 'idle', 'the child seat is free for a relaunch');
});

test('a late review returns a typed no-verdict instead of a ledger error', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, childCallId } = await parentWithLeafChild(c);
  // The child is cancelled while its pre-review is in flight.
  c.root.registry.transition(childCallId, c.root.registry.callRecord(childCallId).ownerId, 'cancelled');
  const result = await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  assert.equal(result.status, 'late');
  assert.equal(result.verdict, null);
  assert.equal(result.targetStatus, 'cancelled');
  assert.equal(c.root.record.paused, false);
  assert.equal(c.root.registry.callRecord(childCallId).status, 'cancelled', 'no verdict is recorded on a settled call');
});

test('a Supervisor waiting for live child calls yields without pausing the root', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, parentCall, childCallId } = await parentWithLeafChild(c);
  // Start the child so the Supervisor has real async work outstanding.
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  assert.equal(c.root.registry.callRecord(childCallId).status, 'running');
  const supervisor = c.member('Supervisor', parentId);
  // A status delivery wakes the Supervisor while the child is still running.
  const parentCallRecord = c.root.registry.callRecord(parentCall.callId);
  const task = c.root.ledger.getTask(parentCallRecord.taskId);
  c.runtime.enqueue(c.root, supervisor, { purpose: 'call', callId: parentCall.callId, instanceId: parentId, taskId: task.id, revision: task.revision, hash: task.hash },
    { objective: 'status check', inputs: { note: 'child still running' } });
  await c.runtime.kick(c.root); await c.drain(c.runtime);
  assert.equal(supervisor.busy, true);
  // The incident turn had already executed side-effecting management tools.
  await c.invoke('Supervisor', 'draft_asset', {
    kind: 'documents', definition: { format: 'slot-agents/document', version: 1, id: 'yield-draft', text: 'work in progress' },
  }, { instanceId: parentId, end: false });
  await c.runtime.afterTurn(supervisor, completed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'waiting for a live child is not a protocol failure');
  assert.equal(c.root.record.supervisorYields.length, 1);
  const delivery = c.root.record.deliveries.filter(item => item.sessionId === supervisor.id).at(-1);
  assert.equal(delivery.state, 'acknowledged', 'a deliberate yield is not an unconfirmed failure');
});

/** A supervised call whose only work assignment has been accepted: report-ready. */
async function acceptedWorkCall(c) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'report-team' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Produce a report', inputs: {} });
  const worker = c.member('Agent', created.instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Collect facts' }] } }, { instanceId: created.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: created.instanceId });
  await c.invoke('Agent', 'submit_result', { outputs: { result: { ok: true } }, summary: 'collected' }, { instanceId: created.instanceId });
  const work = c.root.registry.callRecord(call.callId).assignments.find(assignment => assignment.operation === 'work');
  return { created, call, work, supervisor: c.member('Supervisor', created.instanceId) };
}

test('a malformed report payload gets one submission-only retry after accept_work', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { created, call, supervisor, work } = await acceptedWorkCall(c);
  await c.invoke('Supervisor', 'accept_work', { taskId: work.taskId, decision: 'accept' }, { instanceId: created.instanceId, end: false });
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a report serialization slip does not freeze the root');
  assert.equal(supervisor.submissionOnly, true);
  assert.equal(supervisor.busy, true, 'the report-retry delivery is active');
  const retries = c.root.record.retries ?? [];
  assert.equal(retries.at(-1).mode, 'report-submission');
  const retry = c.root.record.deliveries.filter(delivery => delivery.sessionId === supervisor.id && delivery.state === 'sent').at(-1);
  assert.match(retry.reminder, /report-ready/);
  assert.match(retry.reminder, /submit_report/);
  await c.reject('Supervisor', 'draft_asset', { kind: 'documents', definition: { format: 'slot-agents/document', version: 1, id: 'late', text: 'x' } }, /SUBMISSION_ONLY/, { instanceId: created.instanceId });
  await c.invoke('Supervisor', 'submit_report', { outputs: { result: { summary: 'final brief' } }, summary: 'done' }, { instanceId: created.instanceId });
  assert.equal(supervisor.submissionOnly, false);
  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded', 'the retried report closes the call');
});

test('a second report miss pauses only the call and tells the Coordinator', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { created, call, supervisor, work } = await acceptedWorkCall(c);
  await c.invoke('Supervisor', 'accept_work', { taskId: work.taskId, decision: 'accept' }, { instanceId: created.instanceId, end: false });
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'the root stays live');
  assert.equal(c.root.registry.callRecord(call.callId).status, 'paused');
  assert.equal(c.root.record.reportFailures.length, 1);
  assert.equal(supervisor.submissionOnly, false);
  const notice = c.followups('call-paused').at(-1);
  assert.match(notice.note, /could not submit the final report/);
  assert.match(notice.note, /inspect_recovery/);
});

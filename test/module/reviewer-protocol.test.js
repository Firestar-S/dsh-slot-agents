import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const completed = { data: { reason: { kind: 'completed' } } };

async function team(c, { id = 'review-protocol', limits = {}, tools = { allow: ['read'], deny: [] } } = {}) {
  const module = createSupervisedModuleSpec({ id, tools });
  module.limits = { ...module.limits, ...limits };
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: id });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Exercise the review protocol' });
  return { instanceId, call, worker: c.member('Agent', instanceId), provisioner: c.member('Provisioner', instanceId) };
}

test('a blocked Agent reports divergence, revise_work supersedes it, and the revision is reviewed against the plan history', async t => {
  const c = await conversation(t);
  const { instanceId, call, worker } = await team(c);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Probe the workspace' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  await c.invoke('Agent', 'submit_result', {
    status: 'blocked', outputs: {}, summary: 'Workspace is empty, the plan assumed fixtures',
    divergence: { observed: 'no fixture files exist', expected: 'fixtures exist', impact: 'cannot validate', proposedAdjustment: 'create the fixture first', evidenceRefs: [{ path: 'out/listing.txt' }] },
  }, { instanceId });
  const assignment = c.root.registry.callRecord(call.callId).assignments[0];
  assert.equal(assignment.status, 'awaiting-decision');
  assert.equal(c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workBlocked.workId, assignment.taskId);
  assert.equal(c.root.record.paused, false);

  const revised = await c.invoke('Supervisor', 'revise_work', { taskId: assignment.taskId, reason: 'fixtures missing', adjustment: 'create fixtures first' }, { instanceId });
  assert.equal(revised.status, 'superseded');
  assert.equal(c.root.registry.callRecord(call.callId).planRevisions, 1);
  assert.equal(c.root.ledger.getTask(assignment.taskId).status, 'superseded');

  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Create fixtures, then probe' }] }, scope: 'final' }, { instanceId });
  const review = c.member('Reviewer', instanceId).row.messages.at(-1).inputs;
  assert.equal(review.stage, 'pre');
  assert.equal(review.progressLedger.planRevisions, 1);
  assert.equal(review.progressLedger.adjustments.length, 1);
  assert.match(review.divergence.observed, /no fixture files/);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve', verificationFocus: ['fixture exists'] }, { instanceId });
  assert.equal(worker.busy, true);
});

test('stage-specific clauses are enforced and legacy reason-only rejections still work', async t => {
  const c = await conversation(t);
  const { instanceId, worker } = await team(c, { id: 'clause-stage' });
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId });
  await c.reject('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'acceptance is missing', blockingIssues: [{ clause: 'missing-acceptance', detail: 'post clause on a pre review' }] }, /not valid for a pre review/, { instanceId });
  await c.reject('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'x', blockingIssues: [{ clause: 'not-a-clause', detail: 'x' }] }, /unknown review clause/, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'plan drifts from the objective', blockingIssues: [{ clause: 'objective-drift', detail: 'no probe step' }] }, { instanceId });
  const planned = c.root.record.moduleCalls.at(-1).assignments[0];
  assert.equal(planned.status, 'rejected');
  assert.deepEqual(planned.reviewClauses, ['objective-drift']);
});

test('declared hire is policy-approved with a policy signature, not a fake Reviewer verdict', async t => {
  const c = await conversation(t);
  const { instanceId, provisioner } = await team(c, { id: 'policy-hire' });
  const hire = await c.invoke('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', reason: 'second seat' } }, { instanceId });
  assert.equal(hire.status, 'approved');
  const task = c.root.ledger.getTask(hire.taskId);
  const signature = task.signatures.find(item => item.kind === 'policy-approval');
  assert.ok(signature, 'deterministic approval is recorded as policy-approval');
  assert.equal(signature.policyId, 'declared-hire');
  assert.equal(task.reviews.length, 0, 'no Reviewer verdict was invented');
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  assert.ok(c.member('Supervisor', instanceId).row.messages.at(-1).inputs.hireResult.agentId);
});

test('post-stage report verification can reject a report and the Supervisor must resubmit', async t => {
  const c = await conversation(t);
  const { instanceId, call, worker } = await team(c, { id: 'report-verify' });
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'produce' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'done' }, { instanceId });
  const workId = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workId;
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });

  const first = await c.invoke('Supervisor', 'submit_report', { outputs: {}, summary: 'no evidence' }, { instanceId, verify: false });
  assert.equal(first.status, 'verifying');
  assert.equal(c.root.registry.callRecord(call.callId).pendingReport.taskId, first.reportTaskId);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'evidence missing', blockingIssues: [{ clause: 'unverified-claim', detail: 'no evidence attached' }] }, { instanceId });
  assert.equal(c.root.registry.callRecord(call.callId).status, 'running');
  assert.equal(c.root.registry.callRecord(call.callId).pendingReport, null);
  assert.equal(c.member('Supervisor', instanceId).row.messages.at(-1).inputs.feedback.blockingIssues[0].clause, 'unverified-claim');

  const second = await c.invoke('Supervisor', 'submit_report', { outputs: {}, summary: 'with evidence', evidence: [{ kind: 'test' }] }, { instanceId, verify: false });
  assert.equal(second.status, 'verifying');
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve', verificationFocus: ['evidence exists'] }, { instanceId });
  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded');
  assert.deepEqual(c.root.registry.callRecord(call.callId).reviewFocus, ['evidence exists']);
});

test('a Reviewer that ends without a typed verdict fails only its own review and notifies the Supervisor', async t => {
  const c = await conversation(t);
  const { instanceId, worker } = await team(c, { id: 'reviewer-failure' });
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId });
  const reviewer = c.member('Reviewer', instanceId);
  assert.equal(reviewer.busy, true);
  await c.runtime.afterTurn(reviewer, completed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'first missed handoff is retried, not fatal');
  await c.runtime.afterTurn(reviewer, completed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'Reviewer failure never freezes the root');
  assert.equal(c.root.record.reviewFailures.length, 1);
  assert.ok(c.member('Supervisor', instanceId).row.messages.at(-1).inputs.reviewFailed);
});

test('exhausted review budget escalates to the Coordinator and a grant resumes planning', async t => {
  const c = await conversation(t);
  const { instanceId, call, worker } = await team(c, { id: 'deadlock', limits: { maxReviewRounds: 1 } });
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'objective drift', blockingIssues: [{ clause: 'objective-drift', detail: 'x' }] }, { instanceId });
  await c.reject('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'y' }] } }, /exhausted/i, { instanceId });
  const request = await c.invoke('Supervisor', 'submit_request', { type: 'review-deadlock', reason: 'Reviewer blocks a plan that matches the contract' }, { instanceId });
  assert.equal(request.status, 'open');
  const open = c.root.record.requests.find(item => item.id === request.requestId);
  assert.deepEqual(open.clauses, ['objective-drift']);
  const resolved = await c.invoke('Coordinator', 'resolve_request', { requestId: request.requestId, decision: 'grant-revision', note: 'user approved one more round' });
  assert.equal(resolved.status, 'resolved');
  assert.equal(c.root.registry.callRecord(call.callId).reviewDeadlock, undefined);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'z' }] } }, { instanceId });
  assert.equal(worker.busy, false, 'the fresh plan awaits review instead of bypassing it');
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(worker.busy, true);
});

test('module-authored reviewCriteria is injected while each review still resets its history', async t => {
  const c = await conversation(t);
  let resets = 0;
  c.adapter.resetRoleContext = async () => { resets += 1; return { status: 'reset_done' }; };
  c.adapter.commitRoleContextReset = () => ({ status: 'reset_done' });
  const module = createSupervisedModuleSpec({ id: 'criteria-team' });
  module.positions.reviewer.reviewCriteria = 'DOMAIN_RULE: every write needs a rollback path';
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'criteria' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const reviewer = c.member('Reviewer', created.instanceId);
  assert.match(reviewer.row.options.prompt, /DOMAIN_RULE/);
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'check' });
  const worker = c.member('Agent', created.instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId: created.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: created.instanceId });
  // The reset must NOT run inside the submitting turn: the Host appends the
  // submit_review tool/result after the handler returns, so a replacement here
  // would orphan that result and poison the session for every later request.
  assert.equal(resets, 0, 'the submitting turn never rewrites its own open tool exchange');
  await c.beforeStep(reviewer);
  assert.equal(resets, 1, 'the next review starts from a reset surface');
  assert.equal(reviewer.contextResetPending, true, 'pre-step stages the replacement but has no open step');
  c.fire('session/event', { id: reviewer.id }, { type: 'step/start', data: { turn: 1, step: 1 } });
  assert.equal(reviewer.contextResetPending, false, 'step/start commits the staged replacement inside the open step');
  assert.match(reviewer.row.options.prompt, /DOMAIN_RULE/, 'criteria come from the signed definition, not history');
});

test('a staged Reviewer reset is committed with the next open step position, never during pre-step', async t => {
  const c = await conversation(t);
  const { instanceId, worker } = await team(c, { id: 'reset-step-order' });
  const calls = [];
  c.adapter.resetRoleContext = async row => { calls.push(['prepare', row.id]); return { status: 'reset_done', prepared: 1 }; };
  c.adapter.commitRoleContextReset = (row, position) => { calls.push(['commit', row.id, position]); return { status: 'reset_done' }; };
  const reviewer = c.member('Reviewer', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(reviewer.contextResetPending, true);
  const decision = await c.beforeStep(reviewer);
  assert.equal(decision.kind, 'enter');
  assert.deepEqual(calls.map(item => item[0]), ['prepare'], 'pre-step must not commit a developer/message before step/start');
  assert.equal(reviewer.contextResetPending, true);
  c.fire('session/event', { id: reviewer.id }, { type: 'step/start', data: { turn: 2, step: 1 } });
  assert.deepEqual(calls.map(item => item[0]), ['prepare', 'commit']);
  assert.deepEqual(calls[1][2], { turn: 2, step: 1 }, 'the replacement uses the open step position');
  assert.equal(reviewer.contextResetPending, false);
});

test('a failed Reviewer reset is recorded and does not break the next turn', async t => {
  const c = await conversation(t);
  c.adapter.resetRoleContext = async () => { throw new Error('surface unavailable'); };
  const { instanceId, worker } = await team(c, { id: 'reset-failure' });
  const reviewer = c.member('Reviewer', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(reviewer.contextResetPending, true, 'a submitted review defers its reset to the next turn');
  const decision = await c.beforeStep(reviewer);
  assert.equal(decision.kind, 'enter', 'a failed reset yields to the model request instead of failing the turn');
  assert.equal(reviewer.contextResetPending, false, 'the deferred reset is consumed once');
  assert.equal(c.root.record.reviewerContextReset.status, 'failed');
  assert.match(c.root.record.reviewerContextReset.reason, /surface unavailable/);
});

test('only the Reviewer defers a context reset', async t => {
  const c = await conversation(t);
  const { instanceId, worker } = await team(c, { id: 'reset-scope' });
  const supervisor = c.member('Supervisor', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId });
  assert.equal(supervisor.contextResetPending, undefined);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(supervisor.contextResetPending, undefined);
  assert.equal(c.member('Reviewer', instanceId).contextResetPending, true);
});

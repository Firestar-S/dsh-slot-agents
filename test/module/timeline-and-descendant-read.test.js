import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

async function team(c, alias) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'audit two directories' });
  return { instanceId: created.instanceId, callId: call.callId, agentId: c.member('Agent', created.instanceId).id };
}

test('the model-facing call view carries scheduling facts, not just narration', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'timeline');
  await c.invoke('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId: scope.agentId }, input: { steps: [{ objective: 'read alpha' }] } }, { instanceId: scope.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: scope.instanceId });

  const call = c.root.registry.callRecord(scope.callId);

  // The claim under test is structural: every recorded round has an instant, and the
  // Coordinator projection exposes them. Without this, "did these overlap?" can only be
  // answered by asking a role what it did.
  const work = call.assignments.filter(item => item.operation === 'work');
  assert.ok(work.length >= 1);
  for (const assignment of work) {
    assert.ok(Number.isSafeInteger(assignment.at), `assignment ${assignment.id} needs a creation instant`);
    if (assignment.status !== 'planned') assert.ok(Number.isSafeInteger(assignment.stateAt?.planned),
      'a status change records the instant the previous state ended');
  }
  assert.ok(Number.isSafeInteger(call.createdAt), 'a call records when it was queued');

  const { callView } = await import('../../src/runtime/model-projection.js');
  const projected = callView(call);
  assert.equal(projected.createdAt, call.createdAt);
  assert.ok(Array.isArray(projected.assignments) && projected.assignments.length === call.assignments.length);
  assert.ok(projected.assignments.every(item => Number.isSafeInteger(item.at)));
});

test('a call keeps its original dispatch instant across pause and resume', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'started');
  const call = () => c.root.registry.callRecord(scope.callId);
  // call_module returns after the Supervisor was delivered, so the call is already running.
  const started = call().startedAt;
  assert.ok(Number.isSafeInteger(started), 'dispatching a call stamps its start instant');
  assert.ok(started >= call().createdAt, 'a call cannot start before it was created');

  await c.invoke('Coordinator', 'pause_call', { callId: scope.callId });
  assert.equal(call().status, 'paused');
  await c.invoke('Coordinator', 'resume_call', { callId: scope.callId });
  assert.equal(call().status, 'running');
  assert.equal(call().startedAt, started, 'a resume must not rewrite the original start time');
});

test('the Coordinator may read a settled descendant instance but never an active one', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const parentEntry = await c.library.latest('modules', 'deep-team');
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const parentCall = await c.invoke('Coordinator', 'call_module', { instanceId: parent.instanceId, objective: 'fan out' });
  const parentId = parent.instanceId;

  const childEntry = await c.library.latest('modules', 'supervised-team');
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(childEntry), alias: 'child' }, { instanceId: parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parentId });
  const childCall = await c.invoke('Supervisor', 'call_module', { instanceId: child.instanceId, objective: 'audit alpha' }, { instanceId: parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });

  // Active: still owner-gated, exactly as before.
  await assert.rejects(c.invoke('Coordinator', 'inspect_instance', { instanceId: child.instanceId }),
    /ownership mismatch/, 'an unsettled descendant group stays private');

  // Settle the child call, then the lean roster opens to the Coordinator.
  const childSupervisor = c.member('Supervisor', child.instanceId);
  const childWorkerId = c.member('Agent', child.instanceId).id;
  await c.invoke('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId: childWorkerId }, input: { steps: [{ objective: 'read alpha' }] } }, { instanceId: child.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: child.instanceId });
  const worker = c.runtime.members.get(childWorkerId);
  await c.invoke('Agent', 'submit_result', { outputs: { result: { findings: 3 } }, summary: 'three findings' },
    { toolRef: { member: worker, entry: worker.row.options.tools.find(tool => tool.name === 'submit_result') } });
  await c.invoke('Supervisor', 'accept_work', { taskId: c.root.registry.callRecord(childCall.callId)
    .assignments.filter(item => item.operation === 'work').at(-1).taskId, decision: 'accept' }, { instanceId: child.instanceId });
  await c.invoke('Supervisor', 'submit_report', { outputs: { result: { findings: 3 } }, summary: 'done' }, { instanceId: child.instanceId, verify: false });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: child.instanceId });
  assert.equal(c.root.registry.callRecord(childCall.callId).status, 'succeeded');
  assert.ok(childSupervisor, 'the child group ran its own Supervisor');

  const seen = await c.invoke('Coordinator', 'inspect_instance', { instanceId: child.instanceId });
  assert.equal(seen.descendants, true, 'the read is marked as a descendant carve-out');
  assert.equal(seen.alias, 'child');
  assert.ok(Array.isArray(seen.calls) && seen.calls.some(item => item.id === childCall.callId));
  assert.ok(Number.isSafeInteger(seen.calls.find(item => item.id === childCall.callId).createdAt));
  assert.ok(seen.roster && typeof seen.roster === 'object', 'the lean roster identifies the team');
  assert.equal(seen.module?.hash, exact(childEntry).hash, 'the definition identity travels with the view');
  // Deliberate exclusions: no transcripts, no member contexts, and no business payload.
  // The last one matters because the same record read through inspect_call *does* carry
  // the findings — the two surfaces are intentionally different widths.
  const body = JSON.stringify(seen);
  assert.equal(body.includes('findings'), false, 'business payloads stay out of the roster view');
  assert.equal(seen.transcript, undefined);
  await assert.rejects(c.invoke('Coordinator', 'cancel_call', { callId: childCall.callId, reason: 'try to write' }),
    /ownership mismatch/, 'reading a descendant does not grant control over it');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { submissionToolsFor, terminalToolFor } from '../../src/runtime/handoff-policy.js';
import { ROLE } from '../../src/core/roles.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const malformed = { data: { reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'tool input is invalid JSON' } } } };

async function supervisedCall(c, alias) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'do the work' });
  return { instanceId: created.instanceId, call, supervisor: c.member('Supervisor', created.instanceId) };
}

test('a failed handoff attempt never confiscates the role terminal tool', () => {
  // The pure rule, stated independently of any runtime path: whatever else a turn tried,
  // and even if it already attempted the terminal tool and threw, the retry window keeps
  // the one tool that can close the assignment. This is what stops the rescue path from
  // sealing itself shut.
  for (const role of [ROLE.Supervisor, ROLE.Agent, ROLE.Reviewer, ROLE.Clerk, ROLE.Provisioner]) {
    const terminal = terminalToolFor(role);
    const admitted = submissionToolsFor(role, [terminal, 'submit_plan', 'accept_work']);
    assert.ok(admitted.has(terminal), `${role} retry window must keep ${terminal}`);
  }
});

test('a rejected submit_report does not consume the retry window of the same turn', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c, 'retry-window');
  // Drive the Supervisor to report-ready so its retry mode admits submit_report.
  const agentId = c.member('Agent', instanceId).id;
  await c.invoke('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId }, input: { steps: [{ objective: 'one step' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const worker = c.runtime.members.get(agentId);
  await c.invoke('Agent', 'submit_result', { outputs: { result: { ok: true } }, summary: 'done' },
    { toolRef: { member: worker, entry: worker.row.options.tools.find(tool => tool.name === 'submit_result') } });
  await c.invoke('Supervisor', 'accept_work', { taskId: c.root.registry.callRecord(supervisor.assignment.callId)
    .assignments.filter(item => item.operation === 'work').at(-1).taskId, decision: 'accept' }, { instanceId });

  // A payload mistake: summary nested inside outputs violates the declared port. It throws
  // before anything is committed, so it must not count as an executed action.
  await assert.rejects(
    c.invoke('Supervisor', 'submit_report', { outputs: { result: { ok: true }, summary: 'misplaced' }, summary: 'misplaced' },
      { instanceId, end: false }),
    /declared output port/, 'the malformed report is rejected');
  assert.ok(supervisor.turnToolNames.length === 0 || !supervisor.turnToolNames.includes('submit_report'),
    `a rejected handoff must stay out of the executed set, got ${JSON.stringify(supervisor.turnToolNames)}`);

  // The corrected submission still works in the very same turn.
  const reported = await c.invoke('Supervisor', 'submit_report', { outputs: { result: { ok: true } }, summary: 'corrected' }, { instanceId });
  assert.ok(['verifying', 'succeeded'].includes(reported.status ?? c.root.registry.callRecord(supervisor.assignment.callId).status));
});

test('the submission-only retry window still admits the terminal handoff end to end', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c, 'retry-live');
  // Force one retry round whose executed set already names submit_report.
  await c.runtime.setSubmissionOnly(c.root, supervisor, true, ['submit_report', 'accept_work']);
  assert.equal(supervisor.submissionOnly, true);
  assert.ok(supervisor.submissionTools.has('submit_report'),
    'the lockdown may hide native tools but the runtime gate keeps the closing handoff');
  assert.equal(supervisor.submissionTools.has('cancel_call'), false, 'lifecycle writes stay hidden during the retry');

  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a second miss pauses only the call, never the root');
});

test('a Coordinator grant releases a sealed submission-only window', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c, 'release-path');
  // Reproduce the incident: the role is locked down and cannot close its handoff, so it
  // escalates. The answer must actually lift the lockdown, not just record a decision.
  await c.runtime.setSubmissionOnly(c.root, supervisor, true, ['submit_report']);
  const request = await c.invoke('Supervisor', 'submit_request',
    { type: 'handoff-blocked', reason: 'SUBMISSION_ONLY disabled blocks the only closing tool', options: ['release the lockdown'] },
    { instanceId });
  const open = c.root.record.requests.find(item => item.status === 'open');
  assert.ok(open ?? request, 'the request reaches the Coordinator');
  const requestId = open?.id ?? request.requestId;

  await c.invoke('Coordinator', 'resolve_request', { requestId, decision: 'release submission-only lock', note: 'finish the handoff' });
  assert.equal(supervisor.submissionOnly, false, 'the grant lifted the lockdown');
  assert.equal(c.root.record.submissionOnlyReleases.length, 1, 'and the release is auditable');
  assert.equal(c.root.record.submissionOnlyReleases[0].sessionId, supervisor.id);
});

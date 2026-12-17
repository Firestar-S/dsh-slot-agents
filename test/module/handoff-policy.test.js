import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/roles.js';
import {
  HANDOFF_ACTIONS, HANDOFF_OUTCOMES, classifyHandoff, handoffRetryReminder,
  isModelFormatError, retryModeFor, submissionToolsFor,
} from '../../src/runtime/handoff-policy.js';

const clean = { cleanStop: true, turnError: null };
const malformed = { cleanStop: false, turnError: { code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages stream: tool input is invalid JSON' } };
const hostError = { cleanStop: false, turnError: { code: 'UNKNOWN', message: 'agent has no provider/model' } };
const delivery = { id: 'delivery-1' };

const base = { submitted: false, cancelling: false, handoffFailure: null, replanning: false, awaiting: null, delivery, retries: 0 };

// A single table pins the whole matrix: any future edit that removes a cell (the
// exact shape of the incident) fails here instead of freezing a live root.
const table = [
  ['Coordinator turns are not handoffs', { ...base, role: ROLE.Coordinator, ...clean }, HANDOFF_ACTIONS.NONE, HANDOFF_OUTCOMES.COORDINATOR],
  ['submitted turn needs no action', { ...base, role: ROLE.Supervisor, submitted: true, ...clean }, HANDOFF_ACTIONS.NONE, HANDOFF_OUTCOMES.COMPLETE],
  ['cancelling turn is already settled', { ...base, role: ROLE.Agent, cancelling: true, ...clean }, HANDOFF_ACTIONS.NONE, HANDOFF_OUTCOMES.CANCELLING],
  ['provisioning failure is already settled', { ...base, role: ROLE.Provisioner, handoffFailure: 'boom', ...clean }, HANDOFF_ACTIONS.NONE, HANDOFF_OUTCOMES.PROVISION_FAILED],
  ['replanning turn is driven by its own branch', { ...base, role: ROLE.Supervisor, replanning: true, ...clean }, HANDOFF_ACTIONS.NONE, HANDOFF_OUTCOMES.REPLAN],
  ['a waiting Supervisor yields', { ...base, role: ROLE.Supervisor, awaiting: 'child-calls', ...clean }, HANDOFF_ACTIONS.YIELD, HANDOFF_OUTCOMES.YIELD],
  ['a waiting Supervisor yields even after a JSON slip', { ...base, role: ROLE.Supervisor, awaiting: 'work-assignment', ...malformed }, HANDOFF_ACTIONS.YIELD, HANDOFF_OUTCOMES.YIELD],
  ['a clean stop without a handoff retries once', { ...base, role: ROLE.Supervisor, ...clean }, HANDOFF_ACTIONS.RETRY, HANDOFF_OUTCOMES.RETRY],
  ['a malformed tool JSON retries once', { ...base, role: ROLE.Agent, ...malformed }, HANDOFF_ACTIONS.RETRY, HANDOFF_OUTCOMES.RETRY],
  ['a malformed tool JSON retries even after side effects', { ...base, role: ROLE.Supervisor, ...malformed }, HANDOFF_ACTIONS.RETRY, HANDOFF_OUTCOMES.RETRY],
  ['a second miss settles the role', { ...base, role: ROLE.Supervisor, retries: 1, ...malformed }, HANDOFF_ACTIONS.SETTLE, HANDOFF_OUTCOMES.HANDOFF_MISS],
  ['a missing delivery cannot be retried', { ...base, role: ROLE.Supervisor, delivery: null, ...clean }, HANDOFF_ACTIONS.SETTLE, HANDOFF_OUTCOMES.HANDOFF_MISS],
  ['an Agent Host error still fails closed', { ...base, role: ROLE.Agent, ...hostError }, HANDOFF_ACTIONS.PAUSE_ROOT, HANDOFF_OUTCOMES.HOST_ERROR],
  ['a Supervisor Host error still fails closed', { ...base, role: ROLE.Supervisor, ...hostError }, HANDOFF_ACTIONS.PAUSE_ROOT, HANDOFF_OUTCOMES.HOST_ERROR],
  ['a Provisioner Host error still fails closed', { ...base, role: ROLE.Provisioner, ...hostError }, HANDOFF_ACTIONS.PAUSE_ROOT, HANDOFF_OUTCOMES.HOST_ERROR],
  ['a Reviewer Host error settles the review', { ...base, role: ROLE.Reviewer, ...hostError }, HANDOFF_ACTIONS.SETTLE, HANDOFF_OUTCOMES.HOST_ERROR],
  ['a Clerk Host error settles the query', { ...base, role: ROLE.Clerk, ...hostError }, HANDOFF_ACTIONS.SETTLE, HANDOFF_OUTCOMES.HOST_ERROR],
];

for (const [name, input, action, outcome] of table) {
  test(`handoff policy: ${name}`, () => {
    const decision = classifyHandoff(input);
    assert.equal(decision.action, action);
    assert.equal(decision.outcome, outcome);
  });
}

test('handoff policy: only model JSON slips and clean stops are retryable handoff misses', () => {
  assert.equal(isModelFormatError({ code: 'MALFORMED_RESPONSE' }), true);
  assert.equal(isModelFormatError(new Error('DeepSeek Messages stream: tool input is invalid JSON')), true);
  assert.equal(isModelFormatError({ code: 'UNKNOWN', message: 'no provider/model' }), false);
  assert.equal(isModelFormatError(null), false);
});

test('submission window keeps every closing handoff and drops the tool that already ran', () => {
  const incident = submissionToolsFor(ROLE.Supervisor, ['accept_output']);
  assert.equal(incident.has('accept_output'), false, 'the incident turn must not accept the same output twice');
  assert.equal(incident.has('submit_plan'), true);
  assert.equal(incident.has('submit_report'), true);
  assert.equal(incident.has('submit_request'), true);
  // Read-only inspection stays available even when the failed turn used it.
  assert.equal(submissionToolsFor(ROLE.Reviewer, ['inspect_assignment']).has('inspect_assignment'), true);
  assert.equal(submissionToolsFor(ROLE.Reviewer, []).has('submit_review'), true);
  assert.equal(submissionToolsFor(ROLE.Provisioner, []).has('fulfill_provision'), true);
  assert.equal(submissionToolsFor(ROLE.Clerk, []).has('submit_clerk_report'), true);
  assert.equal(submissionToolsFor(ROLE.Coordinator, []).size, 0);
});

test('retry mode and reminder describe the exact remaining handoff', () => {
  assert.equal(retryModeFor({ role: ROLE.Supervisor, reportReady: true }), 'report-submission');
  assert.equal(retryModeFor({ role: ROLE.Supervisor, reportReady: false }), 'submission-only');
  assert.equal(retryModeFor({ role: ROLE.Agent, reportReady: true }), 'submission-only');
  const report = handoffRetryReminder({ role: ROLE.Supervisor, formatError: true, reportReady: true });
  assert.match(report, /report-ready/);
  assert.match(report, /Call submit_report now/);
  assert.match(report, /prose reply/);
  assert.match(report, /submit_report/);
  assert.match(report, /JSON was invalid/);
  assert.match(report, /disabled business tools/);
  assert.match(report, /attached to the report automatically/);
  const agent = handoffRetryReminder({ role: ROLE.Agent });
  assert.match(agent, /typed handoff/);
  assert.match(agent, /submit_result/);
  assert.match(agent, /JSON compact and valid/);
});

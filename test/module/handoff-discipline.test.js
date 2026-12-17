import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const malformed = { data: { reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages stream: tool input is invalid JSON' } } } };

async function supervisedCall(c) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'handoff' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'coordinate the work' });
  const supervisor = c.member('Supervisor', created.instanceId);
  return { entry, instanceId: created.instanceId, call, supervisor };
}

test('a Supervisor cannot batch a second management action after a terminal handoff', async t => {
  const c = await conversation(t);
  const { entry, instanceId, supervisor } = await supervisedCall(c);
  await c.invoke('Supervisor', 'query_clerk', { scope: 'modules', query: 'supervised-team' }, { instanceId, end: false });
  assert.equal(supervisor.submitted, true, 'query_clerk ends the Supervisor turn');
  await assert.rejects(
    c.invoke('Supervisor', 'instantiate_module', { module: exact(entry), alias: 'second' }, { instanceId, end: false }),
    /TURN_ALREADY_HANDED_OFF/,
  );
  assert.equal(c.root.record.paused, false, 'a stale second handoff does not pause the root');
});

test('a malformed pre-execution response gets one reminded retry instead of a root pause', async t => {
  const c = await conversation(t);
  const { supervisor } = await supervisedCall(c);
  assert.equal(supervisor.turnToolCalls, 0);
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false);
  assert.equal(c.root.record.retries.length, 1);
  assert.equal(c.root.record.retries[0].sessionId, supervisor.id);
  assert.match(c.root.record.retries[0].role, /Supervisor/);
  const retried = c.root.record.deliveries.filter(delivery => delivery.sessionId === supervisor.id && delivery.state === 'sent').at(-1);
  assert.match(retried.reminder, /JSON was invalid/);
});

test('a malformed payload retry carries the exact missing-closer diagnosis', async t => {
  const c = await conversation(t);
  const { supervisor } = await supervisedCall(c);
  supervisor.row.agent.session = { snapshotEvents: () => [{
    type: 'assistant/attempt',
    data: { stream: [
      { type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } },
      { type: 'chunk', chunk: { type: 'tool-call-chunks', index: 0, id: 'call-1', name: 'submit_report',
        args: ['{"outputs":{"result":', '{"summary":"ok"}}'] } },
      { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error' } } },
    ] },
  }] };
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  const retried = c.root.record.deliveries.filter(delivery => delivery.sessionId === supervisor.id && delivery.state === 'sent').at(-1);
  assert.match(retried.reminder, /Failed tool: submit_report/);
  assert.match(retried.reminder, /unclosed JSON structure/);
  assert.match(retried.reminder, /appending "\}"/);
  assert.equal(c.root.record.retries[0].diagnosis.tool, 'submit_report');
  assert.equal(c.root.record.retries[0].diagnosis.appended, '}');
});

test('a malformed response after a real tool execution still gets one submission-only retry', async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c);
  await c.invoke('Supervisor', 'inspect_assignment', {}, { instanceId, end: false });
  assert.ok(supervisor.turnToolCalls > 0, 'the read-only tool executed');
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a formatting slip never freezes the root');
  assert.equal((c.root.record.retries ?? []).length, 1, 'one retry is admitted after real tool execution');
  assert.equal(c.root.record.retries[0].mode, 'submission-only');
  assert.equal(supervisor.submissionOnly, true, 'business tools are hidden for the replay');
  // A second miss on the retry settles the call, never the whole root.
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'the second miss pauses only this call');
  const call = c.root.record.moduleCalls.at(-1);
  assert.equal(call.status, 'paused');
  assert.equal((c.root.record.handoffFailures ?? []).length, 1);
  assert.match(c.followups('call-paused').at(-1).note, /inspect_recovery/);
  const view = await c.invoke('Coordinator', 'inspect_call', { callId: call.id });
  assert.equal(view.diagnostics.retries.length, 1, 'inspect_call exposes the retry record');
});

test('a Supervisor that created a draft gets a retry that cannot draft again', async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c);
  const draft = await c.invoke('Supervisor', 'draft_asset', {
    kind: 'documents',
    definition: { format: 'slot-agents/document', version: 1, id: 'unreviewed-draft', text: 'body' },
  }, { instanceId, end: false });
  assert.ok(draft.id);
  await c.runtime.afterTurn(supervisor, { data: { reason: { kind: 'completed' } } });
  await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a forgotten handoff never freezes the root');
  assert.equal((c.root.record.retries ?? []).length, 1, 'the retry is admitted because it is submission-only');
  assert.equal(c.root.record.assetDrafts.filter(item => item.status === 'pending').length, 1);
  // The replay window cannot create a second unreviewed draft.
  await c.reject('Supervisor', 'draft_asset', {
    kind: 'documents',
    definition: { format: 'slot-agents/document', version: 1, id: 'second-draft', text: 'body' },
  }, /SUBMISSION_ONLY/, { instanceId });
  assert.equal(c.root.record.assetDrafts.filter(item => item.status === 'pending').length, 1);
});

test('a Supervisor reminder retry keeps a response payload shape instead of failing the root', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c);
  const request = await c.invoke('Supervisor', 'submit_request', { type: 'clarification', reason: 'need a ruling' }, { instanceId });
  await c.invoke('Coordinator', 'resolve_request', { requestId: request.requestId, decision: 'approve', note: 'go ahead' });
  // The response delivery is now the Supervisor's current assignment. Ending
  // that turn without a handoff must produce a valid retry, not a schema error.
  supervisor.submitted = false; supervisor.turnToolNames = [];
  await c.runtime.afterTurn(supervisor, { data: { reason: { kind: 'completed' } } });
  await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a response retry must not trip the lifecycle pause');
  const retried = c.root.record.deliveries.filter(delivery => delivery.sessionId === supervisor.id && delivery.retryCount === 1).at(-1);
  assert.equal(retried.kind, 'response');
  assert.equal(retried.payload.decision, 'approve');
  assert.equal(retried.payload.objective, undefined);
});

test('an already accepted child output is not offered again on the retry', async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c);
  // Reproduce the incident turn shape: accept_output already executed, then the
  // plan handoff arrived as invalid JSON.
  supervisor.turnToolNames = ['accept_output'];
  supervisor.turnToolCalls = 1;
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'the incident turn no longer freezes the root');
  assert.equal(supervisor.submissionOnly, true);
  assert.equal(supervisor.submissionTools.has('accept_output'), false, 'the replay window cannot accept twice');
  assert.equal(supervisor.submissionTools.has('submit_plan'), true);
  assert.equal(supervisor.submissionTools.has('submit_report'), true);
  const retried = c.root.record.deliveries.filter(delivery => delivery.sessionId === supervisor.id && delivery.state === 'sent').at(-1);
  assert.match(retried.reminder, /disabled business tools/);
  assert.match(retried.reminder, /submit_plan/);
});

test('an oversized handoff payload is rejected in-turn instead of losing the round', async t => {
  const c = await conversation(t);
  const { instanceId, supervisor } = await supervisedCall(c);
  const worker = c.member('Agent', instanceId);
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', {
    operation: 'work',
    target: { agentId: worker.id },
    input: { steps: ['read the exact target'], data: { blob: 'x'.repeat(20 * 1024) } },
  }, { instanceId, end: false }), error => {
    assert.match(error.message, /HANDOFF_TOO_LARGE/);
    assert.match(error.message, /childCallIds/, 'submit_plan gets its own reference hint');
    return true;
  });
  assert.equal(supervisor.turnToolCalls ?? 0, 0, 'the rejected payload is not counted as executed work');
  assert.equal(supervisor.submitted, false, 'the turn can still submit a smaller handoff');
});

test('a handoff above 8 KB is accepted but the model-visible result carries a warning', async t => {
  const c = await conversation(t);
  const { instanceId } = await supervisedCall(c);
  const worker = c.member('Agent', instanceId);
  const result = await c.invoke('Supervisor', 'submit_plan', {
    operation: 'work',
    target: { agentId: worker.id },
    input: { steps: ['read the exact target'], data: { blob: 'x'.repeat(9 * 1024) } },
  }, { instanceId, end: false });
  assert.ok(result.handoffWarning?.bytes > 8 * 1024);
  assert.match(result.handoffWarning.note, /8 KB/);
});

test('a scope nested inside input is rejected instead of silently becoming final', async t => {
  const c = await conversation(t);
  const { instanceId } = await supervisedCall(c);
  const worker = c.member('Agent', instanceId);
  await c.reject('Supervisor', 'submit_plan', {
    operation: 'work',
    target: { agentId: worker.id },
    input: { scope: 'partial', steps: ['read the exact target'] },
  }, /top level/, { instanceId });
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { instanceView, callView, assignmentView, compactNotice } from '../../src/runtime/model-projection.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

test('model inspection removes ledger/compiler duplication while keeping business output and exact asset refs', () => {
  const ref = { id: 'checker', revision: 2, hash: 'a'.repeat(64) };
  const instance = { id: 'instance', alias: 'check', status: 'idle', moduleRef: ref, bindings: { skill: { kind: 'reference', ref } }, activeCallIds: [], module: { secretInternalDefinition: true }, bindingsHash: 'internal', calls: [{ id: 'call', status: 'succeeded', acceptance: 'accepted', taskId: 'signed-task' }] };
  const projected = instanceView(instance);
  assert.deepEqual(projected.module, ref);
  assert.doesNotMatch(JSON.stringify(projected), /secretInternalDefinition|bindingsHash|taskId/);
  const call = { id: 'call', instanceId: 'instance', objective: 'Check', status: 'succeeded', acceptance: 'pending', contractHash: 'internal', result: { status: 'succeeded', outputs: { files: { kind: 'inline', value: [{ path: 'data/a', verdict: 'pass' }] } }, summary: 'Checked', evidence: [], artifacts: [] } };
  const view = callView(call);
  assert.deepEqual(view.result.outputs.files, [{ path: 'data/a', verdict: 'pass' }]);
  assert.doesNotMatch(JSON.stringify(view), /contractHash|"kind":"inline"/);
  assert.deepEqual(call.result.outputs.files.kind, 'inline');
});

test('routing notifications keep a bounded Clerk body and drop internal coverage', () => {
  const ref = { id: 'skill', revision: 1, hash: 'b'.repeat(64) };
  const clerk = compactNotice({ purpose: 'clerk-result', queryId: 'query', result: { status: 'found', summary: 'Found', sources: [ref], coverage: [{ scanned: 400, invalid: 0 }] } });
  assert.deepEqual(clerk.result.sources, [ref]);
  assert.equal(clerk.result.coverage, undefined);
  assert.equal(clerk.result.summary, 'Found', 'the Coordinator must receive the authored finding, not a placeholder');
  const long = compactNotice({ purpose: 'clerk-result', queryId: 'query', result: { status: 'found', summary: 'x'.repeat(7000), sources: [] } });
  assert.equal(long.result.summaryTruncated, true);
  assert.ok(long.result.summary.length < 7000);
  assert.match(long.result.summary, /truncated/);
  const value = compactNotice({ purpose: 'module-result', callId: 'call', result: { status: 'succeeded', outputs: { verdict: { kind: 'inline', value: 'pass' } }, evidence: [{ tool: 'actual-check' }] } });
  assert.equal(value.result.outputs, undefined);
  assert.equal(value.result.evidence, undefined);
  assert.equal(value.result.summary, 'Subordinate reports the call has finished.');
});

test('models receive addressing not signed task tokens; Host authority remains unchanged', () => {
  const assignment = { purpose: 'execute', callId: 'call', instanceId: 'instance', position: 'worker', taskId: 'signed-task', revision: 8, hash: 'MAC', ownerId: 'owner' };
  assert.deepEqual(assignmentView(assignment), { purpose: 'execute', callId: 'call', instanceId: 'instance', position: 'worker' });
  assert.equal(assignment.hash, 'MAC');
});

test('runtime messages use native agent relay provenance rather than human provenance', () => {
  let seen;
  const runtime = new ModuleRuntime({}, { adapter: { followup(row, text, options) { seen = { row, text, options }; } } });
  const recipient = {};
  runtime.send({ id: 'root' }, recipient, 'clerk-session', { purpose: 'clerk-result', result: { status: 'found', summary: 'Done', sources: [], coverage: [] } });
  assert.equal(seen.row, recipient);
  assert.deepEqual(seen.options.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'clerk-session' });
  assert.equal(JSON.parse(seen.text).result.coverage, undefined);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { correctionEvidence } from '../../src/runtime/retry-evidence.js';
import { rejectedFileArguments } from '../../src/runtime/json-repair.js';
import { allowsCorrectionTool } from '../../src/runtime/handoff-policy.js';
import { HostAdapter } from '../../src/runtime/host-adapter.js';

const args = { file_path: 'file.txt', content: 'PRIVATE' };
const truncated = JSON.stringify(args).slice(0, -1);
function stream(name = 'write', text = truncated) {
  const failure = { code: 'INVALID_TOOL_ARGUMENTS', message: `Tool call "${name}": missing closer\n\nReceived arguments:\n${text}` };
  const chunk = value => ({ type: 'chunk', chunk: value });
  return [chunk({ type: 'block-start', blockType: 'tool-call', index: 0 }),
    { type: 'tool-call-chunks', index: 0, id: 'x', name, args: [''] },
    { type: 'tool-call-chunks', index: 0, id: 'x', args: [text] },
    chunk({ type: 'block-end', index: 0, block: { type: 'tool-call', id: 'x', name, arguments: text } }),
    chunk({ type: 'finish', reason: { kind: 'error', failure } })];
}

async function fixture(t, name) {
  const c = await conversation(t, { seed: false });
  const module = createSupervisedModuleSpec({ id: 'test', tools: { allow: ['read', 'write', 'edit'], deny: [] } });
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module, alias: 'test' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, inputs: {}, objective: 'Work' });
  const w = c.member('Agent', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: w.id }, input: { steps: ['Work'] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const delivery = c.root.record.deliveries.find(d => d.id === w.deliveryId);
  const msg = { role: 'user', id: 'm', source: { kind: 'agent-message', form: 'relay', senderSessionId: w.ownerId },
    content: [{ type: 'text', text: `Agent ${w.ownerId} sent a message:\n${JSON.stringify(w.row.messages.at(-1))}` }] };
  const step = { turn: 3, step: 1 }, attempt = { ...step, stream: stream(name) };
  const failure = attempt.stream.at(-1).chunk.reason.failure;
  const events = [
    ['agent/inbox/spliced', { start: 0, target: 'next-turn', inserted: [structuredClone(msg)] }],
    ['turn/start', { turn: 3 }], ['agent/inbox/spliced', { start: 0, target: 'next-turn', removedCount: 1, inserted: [] }],
    ['step/start', step], ['system/message', step], ['user/message', msg],
    ['user/message', { role: 'user', id: 'rt', source: { kind: 'runtime-context', form: 'snapshot' } }],
    ['request/header', {}], ['request/context', {}], ['assistant/attempt', attempt], ['step/end', step],
    ['turn/end', { turn: 3, reason: { kind: 'error', error: failure } }],
  ].map(([type, data], seq) => ({ type, data, seq, time: delivery.sentAt + seq, ...(type === 'user/message' ? { surfaceOp: 'append' } : {}) }));
  const agent = w.row.agent;
  agent.session = { id: w.id, get seq() { return events.length; }, snapshotEvents: () => events };
  const check = () => correctionEvidence(w, delivery, events.at(-1), { ...c.root, rootId: c.root.id, getMember: id => c.runtime.members.get(id) });
  const end = async () => { await c.runtime.afterTurn(w, events.at(-1)); await c.drain(c.runtime); };
  return { c, w, delivery, instanceId, events, check, end };
}

test('only a verified first-step parameter miss grants one corrected execution; normal guards still narrow it', async t => {
  const { c, w, delivery, check, end, instanceId } = await fixture(t);
  assert.deepEqual(check(), { tool: 'write', args });
  await end();
  assert.equal(delivery.state, 'cancelled');
  assert.equal(w.assignment.correctionTool, 'write');
  assert.equal(w.assignment.retried, 1);
  assert.equal(c.root.record.retries[0].mode, 'argument-correction');
  assert.doesNotMatch(JSON.stringify([c.root.record.retries, c.root.record.deliveries]), /PRIVATE/);
  const exec = { name: 'write', agent: w.row.agent, arguments: args, token: Symbol('exec') };
  const adapter = new HostAdapter({}, { lifecycleOwnedByRuntime: true });
  const row = { ...w.row, ready: true, role: 'Agent', nativeNames: new Set(['write']), expected: new Set(['write']),
    assignment: w.row.options.assignment };
  const can = (name, change = {}) => c.runtime.authorized(c.root, w, name, { ...exec, ...change });
  assert.equal(can('edit'), false);
  assert.equal(can('write', { token: undefined }), false);
  assert.equal(can('write', { arguments: { ...args, content: 'other' } }), false);
  assert.equal(can('write', { arguments: { ...args, file_path: 'other' } }), false);
  assert.equal(can('write', { arguments: { ...args, sandbox_permissions: 'danger-full-access' } }), false);
  assert.equal(adapter._denial(row, exec), undefined);
  assert.match(adapter._denial(row, { ...exec, token: Symbol('exec') }), /Unauthorized|denied/i);
  assert.equal(can('write'), true, 'same host execution may check twice');
  assert.equal(can('write', { token: Symbol('exec') }), false, 'second execution cannot race the first');
  assert.equal(allowsCorrectionTool({ ...w }, 'write', exec), false, 'not restored from saved delivery');
  const call = c.root.registry.callRecord(delivery.callId);
  call.readOnly = true; assert.equal(can('write'), false); delete call.readOnly;
  await c.invoke('Agent', 'submit_result', { outputs: {}, provenance: { retried: 1, note: 'Corrected JSON' } }, { instanceId });
  assert.equal(call.assignments[0].status, 'awaiting-work');
});

test('a previous tool call, partial log, later activity, or changed assignment removes correction authority', async t => {
  const { c, w, events, check, end } = await fixture(t);
  const original = structuredClone(events);
  for (const type of ['tool/call', 'tool/result', 'assistant/message', 'assistant/attempt', 'unknown']) {
    events[8].type = type;
    assert.equal(check(), null);
  }
  events[8].type = 'request/context';
  events[9].data.interrupted = true; assert.equal(check(), null); delete events[9].data.interrupted;
  events[1].seq++; assert.equal(check(), null); events[1].seq--;
  events[0].data.inserted[0].id = 'other'; assert.equal(check(), null); events[0].data.inserted[0].id = 'm';
  events.push({ type: 'session/end-seed' }); assert.equal(check(), null); events.pop();
  w.assignment.revision++; assert.equal(check(), null); w.assignment.revision--;
  assert.deepEqual(events, original);
  assert.ok(check());
  w.turnToolCalls = 1; assert.equal(check(), null);
  await end();
  assert.equal(c.root.record.retries[0].mode, 'submission-only');
  assert.equal(w.submissionOnly, true);
});

test('malformed terminal result is submission-only; a second miss cannot re-arm a worker', async t => {
  const { c, w, end } = await fixture(t, 'submit_result');
  await end();
  assert.equal(w.submissionOnly, true);
  assert.equal(c.root.record.retries[0].mode, 'submission-only');
  await end();
  assert.equal(c.root.record.retries.length, 1);
});

test('provider retries must prove the same unexecuted operation; a second bad correction settles without reinstatement', async t => {
  const { c, w, events, check, end } = await fixture(t);
  const retry = { turn: 3, step: 1, retry: 1, retryId: 'attempt' };
  const copy = structuredClone(events[9]);
  events.splice(10, 0, { type: 'llm/retry', data: { ...retry, failure: copy.data.stream.at(-1).chunk.reason.failure } },
    { type: 'llm/retry-started', data: retry }, copy);
  events.forEach((e, n) => { e.seq = n; e.time = events[0].time + n; });
  assert.deepEqual(check(), { tool: 'write', args });
  events[9].data.stream = stream('read');
  assert.equal(check(), null);
  events[9].data.stream = stream();
  await end();
  assert.equal(w.assignment.correctionTool, 'write');
  await end();
  assert.equal(c.root.record.retries.length, 1);
  assert.equal(w.assignment, null);
  assert.equal(c.root.record.agentFailures.length, 1);
});

test('unknown or mixed streams, valid JSON and ambiguous repairs are not correction evidence', () => {
  assert.deepEqual(rejectedFileArguments(stream('edit', '{ "file_path": "file one", "old_string":"a b", "new_string": "c d" ')).correction,
    { tool: 'edit', args: { file_path: 'file one', old_string: 'a b', new_string: 'c d' } });
  const parallel = stream(); parallel.splice(-1, 0, ...stream().slice(0, -1));
  const interrupted = stream(); interrupted.at(-1).chunk.reason.kind = 'aborted';
  const mismatched = stream(); mismatched[2].id = 'different';
  const unknown = stream(); unknown.at(-1).chunk.reason.failure.code = 'MALFORMED_RESPONSE';
  for (const value of [parallel, interrupted, mismatched, unknown, stream('submit_result'), stream('bash'),
    stream('write', JSON.stringify(args)), stream('write', '{"file_path":"file.txt","content":"'),
    stream('write', '{"file_path":"a","file_path":"b"'), stream('write', '{"file_path":"a","sandbox_permissions":"workspace-write"')]) {
    assert.equal(rejectedFileArguments(value), null);
  }
});

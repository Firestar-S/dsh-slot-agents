import assert from 'node:assert/strict';
import test from 'node:test';
import { retryEvidence } from '../../src/runtime/retry-evidence.js';

function fixture() {
  const assignment = { callId: 'c', instanceId: 'i', purpose: 'execute', position: 'artist' };
  const payload = { objective: 'private objective', constraints: [], acceptance: [], inputs: {} };
  const header = { from: { id: 'supervisor' }, to: { id: 'artist' }, rootId: 'r', instanceId: 'i', callId: 'c', kind: 'call' };
  const delivery = { id: 'd', callId: 'c', state: 'unconfirmed', sessionId: 'artist', kind: 'call', sentAt: 100,
    envelope: { header, payload }, payload, assignment: { ...assignment, taskId: 't', hash: 'private', revision: 1 } };
  const root = { id: 'r', record: { deliveries: [delivery], moduleInstances: [{ id: 'i', module: { positions: { artist: {} } } }] } };
  const message = { role: 'user', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'supervisor' },
    id: 'm', content: [{ type: 'text', text: `Agent supervisor sent a message:\n${JSON.stringify({ purpose: 'call', ...payload, assignment })}` }] };
  const step = { turn: 7, step: 1 }, failure = { code: 'TRANSPORT', message: 'private provider ID' };
  const attempt = { ...step, stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error', failure } } }] };
  const retry = { ...step, retry: 1, retryId: 'retry' };
  const events = [
    ['tool/call', {}], ['agent/inbox/spliced', { start: 0, target: 'next-turn', inserted: [structuredClone(message)] }],
    ['turn/start', { turn: 7 }], ['agent/inbox/spliced', { start: 0, target: 'next-turn', removedCount: 1, inserted: [] }],
    ['step/start', step], ['user/message', message], ['assistant/attempt', structuredClone(attempt)],
    ['llm/retry', retry], ['llm/retry-started', { ...retry }], ['assistant/attempt', attempt], ['step/end', step],
    ['turn/end', { turn: 7, reason: { kind: 'error', error: failure } }], ['session/end-seed', {}], ['permission/preset', {}], ['approval/policy', {}],
  ].map(([type, data], seq) => ({ type, data, seq, time: seq + 99, ...(type === 'user/message' ? { surfaceOp: 'append' } : {}) }));
  const agent = { id: 'artist', status: 'idle', session: { id: 'artist', get seq() { return events.length; }, snapshotEvents: () => events } };
  const member = { id: 'artist', rootId: 'r', ownerId: 'supervisor', instanceId: 'i', position: 'artist', role: 'Agent', row: { agent } };
  const runtime = { root: () => root, ctx: { sessionQuery: { readSession: async id => ({ session: { id }, events }) } } };
  return { events, delivery, agent, root, runtime, check: () => retryEvidence(runtime, member, delivery) };
}

test('legacy relay binds to latest delivery before and after restart without returning message or provider data', async () => {
  const { check, agent } = fixture();
  const evidence = await check();
  assert.equal(evidence.ok, true);
  assert.equal(evidence.attempts, 2);
  assert.equal(evidence.endSeq, 11);
  assert.doesNotMatch(JSON.stringify(evidence), /private/);
  delete agent.session;
  assert.deepEqual(await check(), evidence);
});

for (const [label, change] of Object.entries({
  'later delivery': ({ root }) => root.record.deliveries.push({ sessionId: 'artist' }),
  'different projected objective': ({ delivery }) => { delivery.envelope.payload.objective = 'different'; },
  'changed reissue payload': ({ delivery }) => { delivery.payload = { ...delivery.payload, objective: 'changed' }; },
  'different sender': ({ delivery }) => { delivery.envelope.header.from.id = 'other'; },
  'different inbox message': ({ events }) => { events[1].data.inserted[0].id = 'other'; },
  'changed time boundary': ({ delivery }) => { delivery.sentAt++; },
  'unknown post-restart event': ({ events }) => { events.at(-1).type = 'unknown'; },
  'tool emitted': ({ events }) => { events[6].type = 'tool/call'; },
  'partial tool stream': ({ events }) => { events[6].data.stream.unshift({ type: 'tool-call-chunks' }); },
  'another turn': ({ events }) => { events.at(-1).type = 'turn/start'; },
  'pending message': ({ events }) => { events.at(-1).type = 'agent/inbox/spliced'; },
  'gap': ({ events }) => { events.splice(6, 3); },
  'completion': ({ events }) => { events[11].data.reason.kind = 'completed'; },
  'busy worker': ({ agent }) => { agent.status = 'running'; },
  'snapshot failure': ({ agent }) => { agent.session.snapshotEvents = () => { throw Error('private'); }; },
  'raced read': ({ agent, runtime, events }) => { delete agent.session; runtime.ctx.sessionQuery.readSession = async id => {
    agent.status = 'running'; return { session: { id }, events };
  }; },
})) test(`retry evidence rejects ${label}`, async () => {
  const f = fixture(); change(f);
  const evidence = await f.check();
  assert.equal(evidence.ok, false);
  assert.doesNotMatch(JSON.stringify(evidence), /private/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createInteraction, validateInteraction, projectInteraction, normalizeInteractionPayload } from '../../src/module/interaction.js';
const coordinator = { id: 'root', role: 'Coordinator' };
const supervisor = { id: 'sup', role: 'Supervisor' };
const args = { kind: 'call', sender: coordinator, to: supervisor, rootId: 'root', instanceId: 'instance-a', callId: 'call-a', payload: { objective: 'Inspect', inputs: { count: 2 } } };
test('host envelope carries independent interaction identity and projects only business payload', () => {
  const envelope = createInteraction(args);
  const next = createInteraction(args);
  assert.notEqual(envelope.header.interactionId, next.header.interactionId);
  assert.notEqual(envelope.header.messageId, next.header.messageId);
  assert.equal(envelope.header.callId, next.header.callId);
  assert.deepEqual(projectInteraction(envelope), { purpose: 'call', objective: 'Inspect', inputs: { count: 2 }, constraints: [], acceptance: [] });
  assert.equal(validateInteraction(envelope, { sender: coordinator, receiver: supervisor, rootId: 'root', authorize: () => true }).header.callId, 'call-a');
  assert.throws(() => validateInteraction(envelope), /authorization/);
});
test('all six roles return shared result skeleton but privileged kinds remain role-specific', () => {
  for (const role of ['Coordinator', 'Supervisor', 'Reviewer', 'Provisioner', 'Agent', 'Clerk']) {
    const result = createInteraction({ kind: 'result', sender: { id: role, role }, to: coordinator, rootId: 'root', payload: { status: 'succeeded', outputs: { verdict: 'fail' } } });
    assert.equal(result.payload.status, 'succeeded');
    assert.equal(result.payload.outputs.verdict, 'fail');
  }
  assert.throws(() => createInteraction({ ...args, kind: 'review', sender: { id: 'worker', role: 'Agent' }, payload: { verdict: 'approve' } }), /cannot emit/);
  const provision = createInteraction({ ...args, kind: 'provision', sender: { id: 'prov', role: 'Provisioner' }, payload: { positions: [] } });
  assert.equal(provision.header.kind, 'provision');
});
test('identity, scope, deadline and caller authorization all gate incoming messages', () => {
  const value = createInteraction({ ...args, deadline: '2026-01-01T00:00:00Z' });
  assert.throws(() => validateInteraction(value, { sender: supervisor, authorize: () => true }), /sender identity/);
  assert.throws(() => validateInteraction(value, { receiver: coordinator, authorize: () => true }), /receiver identity/);
  assert.throws(() => validateInteraction(value, { rootId: 'other', authorize: () => true }), /root mismatch/);
  assert.throws(() => validateInteraction(value, { now: () => Date.parse('2026-01-02'), authorize: () => true }), /deadline/);
  const denied = createInteraction(args);
  assert.throws(() => validateInteraction(denied, { authorize: () => false }), /authorization/);
});
test('payloads reject invalid outcomes and ungrounded review approvals', () => {
  assert.throws(() => normalizeInteractionPayload('result', { status: 'completed' }), /execution status/);
  assert.throws(() => normalizeInteractionPayload('review', { verdict: 'reject' }), /reason/);
  assert.throws(() => normalizeInteractionPayload('review', { verdict: 'approve', blockingIssues: ['x'] }), /blockers/);
  assert.throws(() => normalizeInteractionPayload('call', { objective: 'x', from: coordinator }), /unknown field/);
  assert.throws(() => normalizeInteractionPayload('review', { verdict: 'approve', subject: { taskId: 'x', revision: 0, hash: 'a'.repeat(64) } }), /revision/);
});

test('a call payload can carry a reviewed work order and a query can name its witness call', () => {
  const order = normalizeInteractionPayload('call', {
    objective: 'merge the lists',
    steps: [{ objective: 'merge' }],
    data: { alpha: [1] },
    submission: { ports: ['result'] },
  });
  assert.deepEqual(order.steps, [{ objective: 'merge' }]);
  assert.deepEqual(normalizeInteractionPayload('call', { objective: 'x', steps: ['free text step'] }).steps, ['free text step']);
  assert.deepEqual(order.data, { alpha: [1] });
  assert.deepEqual(order.submission, { ports: ['result'] });
  assert.throws(() => normalizeInteractionPayload('call', { objective: 'x', steps: 'nope' }), /steps/);
  assert.throws(() => normalizeInteractionPayload('call', { objective: 'x', data: [] }), /data/);
  const query = normalizeInteractionPayload('query', { scope: 'witness', query: 'who did what', callId: 'call-a' });
  assert.equal(query.callId, 'call-a');
});

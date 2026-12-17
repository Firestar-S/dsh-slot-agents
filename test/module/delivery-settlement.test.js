import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

test('a newer response supersedes older queued/sent responses for the same call', () => {
  const cancellations = [];
  const member = { id: 'supervisor', busy: true, deliveryId: 'delivery-sent', assignment: { callId: 'call-1' },
    submitted: true, row: { agent: { cancel: reason => cancellations.push(reason) } } };
  const root = { record: { deliveries: [
    { id: 'delivery-sent', sessionId: 'supervisor', callId: 'call-1', kind: 'response', state: 'sent' },
    { id: 'delivery-queued', sessionId: 'supervisor', callId: 'call-1', kind: 'response', state: 'queued' },
    { id: 'delivery-call', sessionId: 'supervisor', callId: 'call-1', kind: 'call', state: 'sent' },
    { id: 'delivery-other-call', sessionId: 'supervisor', callId: 'call-2', kind: 'response', state: 'sent' },
    { id: 'delivery-other-session', sessionId: 'other', callId: 'call-1', kind: 'response', state: 'sent' },
  ] } };
  ModuleRuntime.prototype.supersedeResponseDeliveries(root, member, 'call-1');
  const states = Object.fromEntries(root.record.deliveries.map(delivery => [delivery.id, delivery.state]));
  assert.equal(states['delivery-sent'], 'cancelled');
  assert.equal(states['delivery-queued'], 'cancelled');
  assert.equal(states['delivery-call'], 'sent', 'non-response deliveries are not superseded');
  assert.equal(states['delivery-other-call'], 'sent', 'other calls are not superseded');
  assert.equal(states['delivery-other-session'], 'sent', 'other sessions are not superseded');
  assert.equal(member.busy, false);
  assert.equal(member.assignment, null);
  assert.equal(cancellations.length, 1);
});

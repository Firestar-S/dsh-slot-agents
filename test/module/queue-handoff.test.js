import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation, drain } from '../support/conversation.js';

async function reserve(t, gated = true) {
  const c = await conversation(t);
  const module = { format: 'slot-agents/module', version: 1, id: 'reserved-leaf', entry: 'worker',
    interface: { inputs: {}, outputs: {} }, positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] } } } };
  const { id, revision, hash } = await c.library.put('modules', module);
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: { id, revision, hash }, alias: 'reserved' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const first = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'prepare' });
  const second = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'V4', constraints: ['offline'], readOnly: true });
  const promoted = await c.invoke('Coordinator', 'promote_queued_call', { callId: second.callId, objective: 'revised V4',
    ...(gated ? { waitForAcceptedCallId: first.callId } : {}) });
  const target = c.root.registry.instance(promoted.instanceId);
  const source = c.root.registry.callRecord(second.callId);
  assert.equal(target.pendingCall.readOnly, true);
  assert.equal(source.promotion.id, target.pendingCall.promotionId);
  return { c, first, instanceId, target, source };
}

test('reserved handoff waits through completion and only starts once on acceptance, preserving restrictions and context', async t => {
  const { c, first, instanceId, target, source } = await reserve(t);
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'completed art' }, { instanceId });
  await drain(c.runtime);
  assert.equal(source.status, 'queued');
  assert.equal(target.status, 'idle');
  assert.equal(c.root.registry.dequeueEligible(instanceId), null);
  await c.invoke('Coordinator', 'accept_output', { callId: first.callId, decision: 'accept' });
  await drain(c.runtime);
  assert.equal(source.status, 'cancelled');
  const next = c.root.registry.callRecord(source.promotion.callId);
  assert.equal(next.readOnly, true);
  assert.equal(next.objective, 'revised V4');
  assert.equal(next.handoff.objective, 'V4');
  assert.deepEqual(next.handoff.constraints, ['offline']);
  assert.equal(next.handoff.predecessor.summary, 'completed art');
  const delivery = c.root.record.deliveries.find(d => d.callId === next.id);
  assert.deepEqual(delivery.payload.data.handoff, next.handoff);
  await c.runtime.kick(c.root);
  assert.equal(c.root.record.moduleCalls.filter(call => call.instanceId === target.id).length, 1);
});

test('legacy pending record reconstructs readOnly from source and rejects mismatched reservations', async t => {
  const { c, source, target } = await reserve(t, false);
  target.pendingCall.promotionId = 'stale';
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(target.status, 'idle');
  delete target.pendingCall.readOnly;
  delete target.pendingCall.promotionId;
  await c.runtime.kick(c.root);
  assert.equal(c.root.registry.callRecord(source.promotion.callId).readOnly, true);
});

test('rejected predecessor never releases a reserved successor to either queue', async t => {
  const { c, source, first, instanceId, target } = await reserve(t);
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'draft' }, { instanceId });
  await c.invoke('Coordinator', 'accept_output', { callId: first.callId, decision: 'reject', reason: 'missing art' });
  await c.runtime.kick(c.root);
  assert.equal(source.status, 'queued');
  assert.equal(target.status, 'idle');
  assert.equal(target.pendingCall.oldCallId, source.id);
});

test('paused root and legacy starting flag cannot bypass the queue or dispatch a duplicate', async t => {
  const { c, source, target } = await reserve(t, false);
  target.startingPendingCall = true;
  await c.reject('Coordinator', 'call_module', { instanceId: target.id, objective: 'duplicate' }, /Promotion is already starting/);
  const id = target.pendingCall.promotionId;
  target.pendingCall.promotionId = 'stale';
  await c.invoke('Provisioner', 'fulfill_provision');
  target.pendingCall.promotionId = id;
  c.root.record.userPaused = true;
  await c.runtime.startPendingPromotions(c.root);
  assert.equal(target.status, 'idle');
  c.root.record.userPaused = false;
  await c.runtime.kick(c.root);
  assert.equal(c.root.registry.callRecord(source.promotion.callId).readOnly, true);
});

test('cancelling while provisioning revokes both references before late ready', async t => {
  const { c, source, target } = await reserve(t);
  await c.invoke('Coordinator', 'cancel_call', { callId: source.id, reason: 'stop' });
  assert.equal(source.promotion, undefined);
  assert.equal(target.pendingCall, undefined);
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.runtime.kick(c.root);
  assert.equal(c.root.record.moduleCalls.some(call => call.instanceId === target.id), false);
});

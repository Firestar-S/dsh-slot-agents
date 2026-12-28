import test from 'node:test';
import assert from 'node:assert/strict';
import { RecoveryAdmin } from '../../src/runtime/recovery-admin.js';

const resume = { decision: 'resume-queued', reason: 'Check the queue' };
const abandon = { decision: 'abandon-delivery', deliveryId: 'one', reason: 'Uncertain outcome' };

function fixture(record, drainQueuedCalls = () => assert.fail('unexpected drain')) {
  const root = { id: 'root', coordinator: { id: 'root' }, record: { rootId: 'root', enabled: true, paused: true, ...record } };
  const admin = new RecoveryAdmin({ members: new Map(), drainQueuedCalls });
  return { root, admin };
}

test('recovery rechecks after drain, including a failed launch, without claiming business progress', async () => {
  const { root, admin } = fixture({
    moduleInstances: [{ id: 'team', ownerId: 'root', status: 'busy', activeCallIds: [], queuedCallIds: ['next'] }],
    moduleCalls: [{ id: 'next', ownerId: 'root', instanceId: 'team', status: 'queued' }],
  }, async ({ record }) => {
    await Promise.resolve();
    record.moduleCalls[0].status = 'failed';
    Object.assign(record.moduleInstances[0], { queuedCallIds: [], status: 'idle' });
  });
  const { facts, paused, verification, resumeQueued } = await admin.apply(root, root.coordinator, resume);
  assert.equal(resumeQueued, true);
  assert.equal(paused, false);
  assert.equal(facts.paused, paused);
  assert.deepEqual(facts.queuedCalls, []);
  assert.equal(facts.recoveries.at(-1).decision, resume.decision);
  assert.equal(verification.schedulingOpen, true);
  assert.match(verification.summary, /调度已开放.*1 项排队工作启动失败.*业务进展尚未证实/);
});

test('a new pause during drain overrides the optimistic plan', async () => {
  const { root, admin } = fixture({}, ({ record }) => { record.paused = true; record.pauseReason = 'new fault'; });
  const result = await admin.apply(root, root.coordinator, resume);
  assert.equal(result.paused, true);
  assert.ok(result.facts.reasons.includes('new fault'));
  assert.equal(result.verification.schedulingOpen, false);
  assert.match(result.verification.summary, /仍暂停/);
});

test('user pause remains distinct from clearing the fault pause', async () => {
  const { root, admin } = fixture({ userPaused: true });
  const { paused, verification } = await admin.apply(root, root.coordinator, resume);
  assert.equal(paused, false);
  assert.equal(verification.schedulingOpen, false);
  assert.match(verification.summary, /手动暂停/);
});

test('only a matching one-use human preview can settle a delivery; other uncertainty stays paused', async () => {
  const { root, admin } = fixture({ sessions: [{ id: 'agent' }],
    deliveries: ['one', 'two'].map(id => ({ id, sessionId: 'agent', state: 'unconfirmed' })) });
  await assert.rejects(admin.apply(root, root.coordinator, abandon), /explicit human decision/);
  const first = admin.preview(root, abandon);
  await assert.rejects(admin.confirm(root, { ...abandon, deliveryId: 'two' }, first.token), /已变化/);
  await assert.rejects(admin.confirm(root, abandon, first.token), /已失效/);
  assert.ok(root.record.deliveries.every(item => item.state === 'unconfirmed'));
  const { token } = admin.preview(root, abandon);
  const result = await admin.confirm(root, abandon, token);
  assert.equal(result.paused, true);
  assert.equal(result.verification.schedulingOpen, false);
  assert.match(result.verification.summary, /仍暂停/);
  assert.deepEqual(result.facts.unconfirmedDeliveries.map(item => item.deliveryId), ['two']);
  assert.equal(result.facts.recoveries.at(-1).userConfirmed, true);
  await assert.rejects(admin.confirm(root, abandon, token), /已失效/);
});

test('cancel before clearing an assignment, require host idle, then require a fresh confirmation', async () => {
  const { root, admin } = fixture({ sessions: [{ id: 'agent' }], deliveries: [{ id: 'one', sessionId: 'agent', state: 'sent' }] }, () => {});
  const agent = { status: 'running', cancelled: 0, cancel() { this.cancelled++; } };
  const live = { busy: true, assignment: { purpose: 'query' }, deliveryId: 'one', row: { agent } };
  admin.runtime.members.set('agent', live);
  const { token } = admin.preview(root, abandon);
  await assert.rejects(admin.confirm(root, abandon, token), /尚未确认原执行已停止/);
  assert.equal(agent.cancelled, 1);
  assert.equal(live.assignment.purpose, 'query');
  assert.equal(root.record.deliveries[0].state, 'sent');
  assert.equal(root.record.paused, true);
  agent.status = 'idle';
  await assert.rejects(admin.confirm(root, abandon, token), /已失效/);
  const result = await admin.confirm(root, abandon, admin.preview(root, abandon).token);
  assert.equal(result.verification.schedulingOpen, true);
  assert.equal(live.assignment, null);
  assert.equal(root.record.deliveries[0].state, 'cancelled');
});

test('a worker matching both the call and delivery is cancelled once before any cleanup', async () => {
  const call = { id: 'current', ownerId: 'root', instanceId: 'team', status: 'paused' };
  const assignment = { callId: call.id };
  const { root, admin } = fixture({ sessions: [{ id: 'worker' }], moduleCalls: [call],
    moduleInstances: [{ id: 'team', ownerId: 'root', status: 'busy', activeCallIds: [call.id] }],
    deliveries: [{ id: 'work', sessionId: 'worker', callId: call.id, assignment, state: 'sent' }] });
  const agent = { status: 'running', cancelled: 0, cancel() { this.cancelled++; } };
  const live = { assignment, busy: true, deliveryId: 'work', row: { agent } };
  root.registry = { callRecord: () => call };
  admin.runtime.members.set('worker', live);
  admin.runtime.instanceSessions = () => [live];
  const args = { decision: 'abandon-call', callId: call.id, reason: 'Stop this attempt' };
  const preview = admin.preview(root, args);
  await assert.rejects(admin.confirm(root, args, preview.token), /尚未确认原执行已停止/);
  assert.equal(agent.cancelled, 1);
  assert.equal(live.assignment, assignment);
  assert.equal(call.status, 'paused');
  assert.equal(root.record.deliveries[0].state, 'sent');
});

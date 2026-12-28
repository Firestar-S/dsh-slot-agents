import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectRecovery } from '../../src/runtime/module-recovery.js';
import { workIssues } from '../../src/runtime/work-issues.js';
import { dashboardReadModel } from '../../src/dashboard/read-model.js';

function fixture() {
  return { id: 'r', record: { rootId: 'r', enabled: true, paused: true, pauseReason: 'pool exhausted: TRANSPORT codex API request failed',
    moduleInstances: [{ id: 'i', ownerId: 'r', status: 'busy', activeCallIds: ['a'], queuedCallIds: ['q'] }],
    moduleCalls: ['a', 'q'].map(id => ({ id, ownerId: 'r', instanceId: 'i', status: id === 'q' ? 'queued' : 'paused' })),
    sessions: [{ id: 's', instanceId: 'i' }],
    deliveries: ['x', 'y'].map(id => ({ id, callId: 'a', state: 'unconfirmed', sessionId: 's', assignment: { callId: 'a', secret: 'private' } })) } };
}

test('dashboard and Coordinator group uncertainty, never recommend replay, do not leak assignment', async () => {
  const root = fixture(), before = structuredClone(root);
  const facts = inspectRecovery(root);
  assert.deepEqual(facts.issues.map(i => i.kind), ['resource', 'uncertain']);
  assert.deepEqual(facts.issues[1].deliveryIds, ['x', 'y']);
  assert.equal(facts.issues[1].decision, 'abandon-call');
  assert.equal(facts.canResumeQueued, false);
  const state = await dashboardReadModel({}, { status: () => ({ paused: true, enabled: true }) }, root);
  assert.deepEqual(state.issues, facts.issues);
  assert.doesNotMatch(JSON.stringify(state.issues), /private|resume-queued/);
  assert.deepEqual(root, before);
});

test('retry, request, disabled, registry and safe paths are distinct', () => {
  const root = fixture(), r = root.record;
  r.paused = false; r.moduleCalls[0].status = 'running';
  r.requests = [{ to: 'r', status: 'open' }];
  assert.deepEqual(inspectRecovery(root, [{ callId: 'a', hostWait: { retry: 1 } }]).issues.map(i => i.kind), ['retry', 'request']);
  r.paused = true; r.enabled = false;
  assert.equal(inspectRecovery(root).issues[0].kind, 'disabled');
  r.enabled = true; r.moduleInstances[0].activeCallIds = [];
  assert.equal(inspectRecovery(root).issues[0].kind, 'registry');
  r.moduleInstances[0].activeCallIds = ['a']; r.deliveries.forEach(d => d.state = 'queued');
  assert.equal(inspectRecovery(root).issues.at(-1).decision, 'resume-queued');
});

test('independent delivery and nested calls require distinct confirmation targets, cycles fail closed', () => {
  const { record } = fixture();
  const child = { id: 'c', parentCallId: 'a', ownerId: 'supervisor', status: 'paused' };
  record.moduleCalls.push(child);
  const facts = { orphanFacts: [], unconfirmedDeliveries: [{ deliveryId: 'solo' }, { deliveryId: 'nested', callId: 'c' }] };
  const issues = () => workIssues('r', record, facts);
  assert.equal(issues()[1].decision, 'abandon-delivery');
  assert.equal(issues()[2].callId, 'a');
  child.parentCallId = 'c';
  assert.equal(issues()[0].kind, 'unknown');
  assert.equal(issues().some(i => i.decision), false);
});

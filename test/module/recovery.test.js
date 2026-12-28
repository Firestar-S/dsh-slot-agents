import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectRecovery, recoveryPlan } from '../../src/runtime/module-recovery.js';
import { canonical } from '../../src/store/canonical.js';

function fixture() {
  return { id: 'root', record: {
    rootId: 'root', enabled: true, paused: true, pauseReason: 'Interrupted during handoff',
    moduleInstances: [{ id: 'instance', ownerId: 'root', status: 'busy', activeCallIds: ['call'] }],
    moduleCalls: [{ id: 'call', instanceId: 'instance', ownerId: 'root', parentCallId: null, status: 'running' }],
    sessions: [{ id: 'worker', role: 'Agent', instanceId: 'instance' }],
    deliveries: [{ id: 'delivery', sessionId: 'worker', callId: 'call', assignment: { callId: 'call', purpose: 'execute' }, state: 'queued' }],
    requests: [],
  } };
}

test('inspect exposes host recovery facts without mutating paused record', () => {
  const root = fixture(), before = canonical(root.record);
  const facts = inspectRecovery(root);
  assert.equal(facts.paused, true); assert.equal(facts.enabled, true); assert.equal(facts.canResumeQueued, true);
  assert.deepEqual(facts.orphanFacts, []); assert.deepEqual(facts.unconfirmedDeliveries, []);
  assert.deepEqual(facts.activeCalls[0].queuedDeliveryIds, ['delivery']);
  facts.activeCalls[0].queuedDeliveryIds.push('forged');
  assert.equal(canonical(root.record), before);
});

test('FIFO calls need no delivery; occupied calls and queued deliveries are distinct', () => {
  const root = fixture(), instance = root.record.moduleInstances[0];
  instance.queuedCallIds = ['z', 'a'];
  for (const id of instance.queuedCallIds) root.record.moduleCalls.push({ id, instanceId: instance.id, ownerId: 'root', status: 'queued' });
  const facts = inspectRecovery(root);
  assert.equal(facts.canResumeQueued, true);
  assert.deepEqual(facts.activeCalls.map(item => item.callId), ['call']);
  assert.deepEqual(facts.queuedCalls.map(item => item.callId), ['z', 'a']);
  for (const invalid of [undefined, null, ['a', 'z'], ['z', 'z'], ['a'], ['z', 'a', 'missing']]) {
    if (invalid === undefined) delete instance.queuedCallIds; else instance.queuedCallIds = invalid;
    assert.equal(inspectRecovery(root).canResumeQueued, false);
  }
  instance.queuedCallIds = ['z', 'a'];
  instance.activeCallIds = []; root.record.moduleCalls.shift(); root.record.deliveries = [];
  assert.equal(inspectRecovery(root).canResumeQueued, true);
  root.record.moduleCalls[0].ownerId = 'wrong';
  assert.equal(inspectRecovery(root).canResumeQueued, false);
});

test('stale promotion targets, changed gates and partially committed starts block resume', () => {
  const root = fixture();
  root.record.moduleInstances[0].queuedCallIds = ['q'];
  root.record.moduleCalls.push({ id: 'q', ownerId: 'root', instanceId: 'instance', status: 'queued',
    promotion: { id: 'p', instanceId: 'next', waitForAcceptedCallId: 'call' } });
  const pending = { oldCallId: 'q', promotionId: 'p', waitForAcceptedCallId: 'call' };
  const next = { id: 'next', ownerId: 'root', status: 'idle', activeCallIds: [], pendingCall: pending };
  root.record.moduleInstances.push(next);
  assert.equal(inspectRecovery(root).canResumeQueued, true);
  for (const patch of [{ targetCallId: 'already-started' }, { waitForAcceptedCallId: 'other' }, { promotionId: 'stale' }]) {
    next.pendingCall = { ...pending, ...patch };
    assert.ok(inspectRecovery(root).orphanFacts.some(item => item.type === 'invalid-pending-promotion'));
  }
});

function parallelFixture() {
  const root = fixture(), instance = root.record.moduleInstances[0];
  instance.activeCallIds = ['call', 'call-2'];
  root.record.moduleCalls.push({ id: 'call-2', instanceId: 'instance', ownerId: 'root', parentCallId: null, status: 'running' });
  root.record.sessions.push({ id: 'worker-2', role: 'Agent', instanceId: 'instance' });
  root.record.deliveries.push({ id: 'delivery-2', sessionId: 'worker-2', callId: 'call-2', assignment: { callId: 'call-2', purpose: 'execute' }, state: 'queued' });
  return root;
}

test('two legitimate parallel active calls are consistent facts, not orphans', () => {
  const root = parallelFixture(), facts = inspectRecovery(root);
  assert.deepEqual(facts.orphanFacts, []);
  assert.deepEqual(facts.activeCalls.map(call => call.callId).sort(), ['call', 'call-2']);
  assert.equal(facts.canResumeQueued, true);
  assert.deepEqual(recoveryPlan(root, { actorId: 'root', decision: 'resume-queued', reason: 'Both calls have pending queued deliveries' }).abandonCallIds, []);
});

test('recovery is fail-closed when a parallel active-call array disagrees with the calls', () => {
  for (const mutate of [
    instance => { instance.activeCallIds = ['call']; },
    instance => { instance.activeCallIds = ['call-2', 'call']; },
    instance => { instance.activeCallIds = ['call', 'call']; },
    instance => { instance.activeCallIds = ['call', 'call-2', 'call-3']; },
    instance => { delete instance.activeCallIds; },
  ]) {
    const root = parallelFixture(); mutate(root.record.moduleInstances[0]);
    const facts = inspectRecovery(root);
    assert.equal(facts.orphanFacts.some(fact => fact.type === 'instance-active-call-mismatch'), true);
    assert.equal(facts.canResumeQueued, false);
  }
});

test('resume-queued requires exact Coordinator, explicit reason and never mutates state', () => {
  const root = fixture(), before = canonical(root.record);
  const plan = recoveryPlan(root, { actorId: 'root', decision: 'resume-queued', reason: 'User confirmed remaining work never sent' });
  assert.deepEqual(plan.abandonCallIds, []); assert.deepEqual(plan.cancelDeliveryIds, []);
  assert.equal(plan.resumeQueued, true); assert.equal(plan.externalEffectsRolledBack, false);
  assert.equal(canonical(root.record), before);
  for (const args of [
    { actorId: 'supervisor', decision: 'resume-queued', reason: 'x' },
    { actorId: 'root', decision: 'replay-all', reason: 'x' },
    { actorId: 'root', decision: 'resume-queued', reason: '' },
    { actorId: 'root', decision: 'resume-queued', reason: 'x', callId: 'call' },
  ]) assert.throws(() => recoveryPlan(root, args));
});

for (const state of ['sent', 'unconfirmed']) {
  test(`${state} deliveries block automatic resume and explicit abandon preserves truthful effects`, () => {
    const root = fixture(); root.record.deliveries[0].state = state;
    const before = canonical(root.record), facts = inspectRecovery(root);
    assert.equal(facts.canResumeQueued, false);
    assert.deepEqual(facts.unconfirmedDeliveries, [{ deliveryId: 'delivery', sessionId: 'worker', callId: 'call', state, purpose: 'execute' }]);
    assert.throws(() => recoveryPlan(root, { actorId: 'root', decision: 'resume-queued', reason: 'retry' }), /Cannot resume/);
    const plan = recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'Execution effects cannot be verified; abandon this call' });
    assert.deepEqual(plan.abandonCallIds, ['call']); assert.deepEqual(plan.cancelDeliveryIds, ['delivery']);
    assert.equal(plan.resumeQueued, true); assert.equal(plan.externalEffectsRolledBack, false);
    assert.equal(canonical(root.record), before);
  });
}

test('abandon returns accepted work results as workSalvage', () => {
  const root = fixture();
  root.record.moduleCalls[0].assignments = [{ operation: 'work', status: 'accepted', taskId: 'task-work', scope: 'partial' }];
  root.ledger = { getTask: id => id === 'task-work' ? { result: { summary: 'stage output',
    outputs: { result: { kind: 'inline', value: { answer: 'kept' } } }, evidence: [{ file: 'a.txt' }] } } : null };
  const plan = recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'User abandons the failed call' });
  assert.equal(plan.workSalvage.length, 1);
  assert.equal(plan.workSalvage[0].taskId, 'task-work');
  assert.deepEqual(plan.workSalvage[0].outputs, { result: { answer: 'kept' } });
});

test('abandon includes active descendants but never historical terminal calls', () => {
  const root = fixture();
  root.record.moduleInstances.push({ id: 'child-instance', ownerId: 'supervisor', status: 'busy', activeCallIds: ['child'] });
  root.record.moduleCalls.push({ id: 'child', instanceId: 'child-instance', ownerId: 'supervisor', parentCallId: 'call', status: 'paused' });
  root.record.moduleCalls.push({ id: 'old', instanceId: 'child-instance', ownerId: 'supervisor', parentCallId: 'call', status: 'succeeded' });
  root.record.sessions.push({ id: 'child-worker', instanceId: 'child-instance' });
  root.record.deliveries.push({ id: 'child-delivery', sessionId: 'child-worker', callId: 'child', assignment: { callId: 'child' }, state: 'unconfirmed' });
  root.record.deliveries.push({ id: 'history', sessionId: 'child-worker', callId: 'old', assignment: { callId: 'old' }, state: 'acknowledged' });
  const plan = recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'Explicit whole call abandonment' });
  assert.deepEqual(plan.abandonCallIds, ['call', 'child']);
  assert.deepEqual(plan.cancelDeliveryIds, ['delivery', 'child-delivery']);
  assert.throws(() => recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'child', reason: 'x' }), /root-owned/);
  root.record.moduleCalls[0].status = 'succeeded';
  assert.throws(() => recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'x' }), /completed/);
});

test('unrelated uncertainty and root provisioning cannot be silently cleared by abandoning one call', () => {
  const root = fixture();
  root.record.deliveries.push({ id: 'root-hire', sessionId: 'worker', callId: null, assignment: { purpose: 'provision' }, state: 'unconfirmed' });
  const plan = recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'Stop one call' });
  assert.equal(plan.resumeQueued, false);
  assert.deepEqual(plan.cancelDeliveryIds, ['delivery']);
  root.record.enabled = false;
  assert.equal(inspectRecovery(root).canResumeQueued, false);
  assert.equal(recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'Stop disabled call' }).resumeQueued, false);
});

test('orphans, ownership mismatch, duplicate ids and active-call inconsistencies block queued resume', () => {
  for (const change of [
    root => { root.record.moduleInstances[0].activeCallIds = []; },
    root => { root.record.moduleInstances[0].activeCallIds = ['call', 'call']; },
    root => { delete root.record.moduleInstances[0].activeCallIds; },
    root => { root.record.moduleInstances[0].status = 'idle'; },
    root => { root.record.moduleCalls[0].ownerId = 'forged'; },
    root => { root.record.moduleCalls[0].instanceId = 'missing'; },
    root => { root.record.deliveries[0].sessionId = 'missing'; },
    root => { root.record.deliveries[0].assignment.callId = 'wrong'; },
    root => { root.record.deliveries.push({ ...root.record.deliveries[0] }); },
    root => { root.record.moduleCalls.push({ ...root.record.moduleCalls[0] }); },
    root => { root.record.deliveries = []; },
  ]) {
    const root = fixture(); change(root);
    assert.equal(inspectRecovery(root).canResumeQueued, false);
    assert.equal(inspectRecovery(root).orphanFacts.length > 0, true);
    assert.throws(() => recoveryPlan(root, { actorId: 'root', decision: 'resume-queued', reason: 'Do not guess' }));
  }
});

test('legitimate open request is explicit pending work, not a replay or orphan', () => {
  const root = fixture(); root.record.deliveries = [];
  root.record.moduleCalls[0].status = 'waiting-request';
  root.record.requests.push({ id: 'request', status: 'open', assignment: { callId: 'call' } });
  const facts = inspectRecovery(root);
  assert.equal(facts.activeCalls[0].waitingForRequest, true);
  assert.deepEqual(facts.orphanFacts, []);
  assert.equal(facts.canResumeQueued, true);
});

test('invalid root identity and unknown call selection reject without any mutation', () => {
  const root = fixture();
  assert.throws(() => recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'unknown', reason: 'x' }), /root-owned/);
  root.record.rootId = 'different';
  assert.throws(() => inspectRecovery(root), /identity/);
});

test('abandon-delivery clears a call-less unconfirmed delivery without replay', () => {
  const root = {
    id: 'root-id',
    record: {
      rootId: 'root-id', enabled: true, paused: true, pauseReason: 'Role turn ended without verified handoff',
      moduleInstances: [], moduleCalls: [], sessions: [{ id: 'clerk', role: 'Clerk', instanceId: null }],
      deliveries: [{ id: 'delivery-1', sessionId: 'clerk', callId: null, assignment: { purpose: 'query', queryId: 'query-1', taskId: 'task-1' }, state: 'unconfirmed' }],
      interactions: [], requests: [],
    },
    members: new Map([['clerk', { id: 'clerk', busy: false, assignment: null }]]),
  };
  const facts = inspectRecovery(root);
  assert.equal(facts.unconfirmedDeliveries.length, 1);
  assert.equal(facts.canResumeQueued, false);

  const plan = recoveryPlan(root, { actorId: 'root-id', decision: 'abandon-delivery', deliveryId: 'delivery-1', reason: 'Clerk never reported' });
  assert.deepEqual(plan.cancelDeliveryIds, ['delivery-1']);
  assert.deepEqual(plan.cancelTaskIds, ['task-1']);
  assert.deepEqual(plan.queryIds, ['query-1']);
  assert.equal(plan.resumeQueued, true, 'the only uncertainty was the abandoned delivery');
  assert.equal(plan.externalEffectsRolledBack, false);
  assert.equal(root.record.deliveries[0].state, 'unconfirmed', 'planning never mutates state');

  assert.throws(() => recoveryPlan(root, { actorId: 'root-id', decision: 'abandon-delivery', deliveryId: 'missing', reason: 'x' }), /exact queued, sent or unconfirmed delivery/);
  assert.throws(() => recoveryPlan(root, { actorId: 'root-id', decision: 'abandon-delivery', deliveryId: 'delivery-1', callId: 'call', reason: 'x' }), /selects a delivery/);
  assert.throws(() => recoveryPlan(root, { actorId: 'intruder', decision: 'abandon-delivery', deliveryId: 'delivery-1', reason: 'x' }), /exact root Coordinator/);
});

test('abandon-delivery refuses deliveries of an active call', () => {
  const root = {
    id: 'root-id',
    record: {
      rootId: 'root-id', enabled: true, paused: true, pauseReason: null,
      moduleInstances: [{ id: 'i1', ownerId: 'root-id', ownerGroupId: 'root-id', alias: 'team', status: 'busy', activeCallIds: ['call-1'], bindings: {}, definitionHash: 'a'.repeat(64), moduleRef: null, module: {} }],
      moduleCalls: [{ id: 'call-1', instanceId: 'i1', ownerId: 'root-id', status: 'running', parentCallId: null }],
      sessions: [], deliveries: [{ id: 'delivery-1', sessionId: 'reviewer', callId: 'call-1', assignment: { purpose: 'review' }, state: 'sent' }], interactions: [], requests: [],
    },
    members: new Map(),
  };
  assert.throws(() => recoveryPlan(root, { actorId: 'root-id', decision: 'abandon-delivery', deliveryId: 'delivery-1', reason: 'x' }), /abandoned through abandon-call/);
});

test('abandon dedupes cancelled tasks and keeps surviving child calls attributable', () => {
  const root = fixture();
  root.record.moduleCalls.push({ id: 'child-done', instanceId: 'child-instance', ownerId: 'supervisor', parentCallId: 'call', status: 'succeeded' });
  root.record.moduleCalls.push({ id: 'child-live', instanceId: 'child-instance', ownerId: 'supervisor', parentCallId: 'call', status: 'running' });
  const first = { id: 'delivery', sessionId: 'worker', callId: 'call', assignment: { callId: 'call', purpose: 'execute', taskId: 'task-a' }, state: 'queued' };
  root.record.deliveries = [first,
    { id: 'delivery-copy', sessionId: 'worker', callId: 'call', assignment: { callId: 'call', purpose: 'execute', taskId: 'task-a' }, state: 'queued' }];
  const plan = recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'Stop the whole call' });
  assert.deepEqual(plan.cancelTaskIds, ['task-a']);
  assert.deepEqual(plan.survivingCallIds, ['child-done']);
});

test('abandoning a parent call returns settled child results as salvage', () => {
  const root = fixture();
  root.record.moduleCalls.push({
    id: 'child', instanceId: 'child-instance', ownerId: 'supervisor', parentCallId: 'call',
    status: 'succeeded', acceptance: 'accepted',
    result: { outputs: { result: { kind: 'inline', value: { alpha: [1, 2] } } }, evidence: ['alpha read'], summary: 'alpha audit done' },
  });
  const plan = recoveryPlan(root, { actorId: 'root', decision: 'abandon-call', callId: 'call', reason: 'Supervisor handoff failed twice' });
  assert.deepEqual(plan.survivingCallIds, ['child']);
  assert.equal(plan.salvage.length, 1, 'the child audit is handed back, not reported as lost');
  assert.equal(plan.salvage[0].callId, 'child');
  assert.equal(plan.salvage[0].summary, 'alpha audit done');
  assert.deepEqual(plan.salvage[0].outputs.result.value, { alpha: [1, 2] });
  assert.deepEqual(plan.salvage[0].evidence, ['alpha read']);
});

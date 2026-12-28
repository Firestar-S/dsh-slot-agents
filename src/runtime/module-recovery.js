import { clone } from '../store/canonical.js';
import { businessOutputs } from './model-projection.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { callIndexes } from './call-index.js';
import { workIssues } from './work-issues.js';

const unresolved = new Set(['sent', 'unconfirmed']);
const actionable = DELIVERY_PENDING;
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const text = (value, label) => assert(typeof value === 'string' && value.trim(), `${label} must be nonempty`);

/** Host facts only. No clock guesses, PID expiry, retries, ledger writes or model. */
export function inspectRecovery(root, supervision = []) {
  assert(root && typeof root.id === 'string' && root.record, 'Native module root required');
  const record = clone(root.record);
  assert(record.rootId === root.id, 'Recovery root identity mismatch');
  assert(typeof record.enabled === 'boolean' && typeof record.paused === 'boolean', 'Invalid root recovery lifecycle');
  const instances = record.moduleInstances ?? [], calls = record.moduleCalls ?? [], deliveries = record.deliveries ?? [], sessions = record.sessions ?? [], requests = record.requests ?? [];
  for (const value of [instances, calls, deliveries, sessions, requests]) assert(Array.isArray(value), 'Invalid recovery registry');
  const instanceMap = new Map(instances.map(value => [value.id, value]));
  const callMap = new Map(calls.map(value => [value.id, value]));
  const sessionMap = new Map(sessions.map(value => [value.id, value]));
  const orphanFacts = [];
  const duplicateIds = (values, label) => {
    const seen = new Set();
    for (const value of values) {
      if (!value || typeof value.id !== 'string' || !value.id || seen.has(value.id)) orphanFacts.push({ type: `invalid-${label}-identity`, id: value?.id ?? null });
      seen.add(value?.id);
    }
  };
  duplicateIds(instances, 'instance'); duplicateIds(calls, 'call'); duplicateIds(deliveries, 'delivery'); duplicateIds(sessions, 'session');
  const sameIds = (left, right) => Array.isArray(left) && left.length === right.length &&
    new Set(left).size === left.length && left.every((id, index) => typeof id === 'string' && id.trim() && id === right[index]);
  const { active, queued } = callIndexes(calls);
  for (const instance of instances) {
    const recorded = instance.activeCallIds;
    const expected = active.get(instance.id) ?? [], fifo = queued.get(instance.id) ?? [];
    const consistent = sameIds(recorded, expected) && (instance.status === 'busy') === (expected.length + fifo.length > 0);
    if (!consistent) orphanFacts.push({ type: 'instance-active-call-mismatch', instanceId: instance.id, callIds: Array.isArray(recorded) ? [...recorded] : null });
    if (!sameIds(instance.queuedCallIds === undefined ? [] : instance.queuedCallIds, fifo)) {
      orphanFacts.push({ type: 'instance-queued-call-mismatch', instanceId: instance.id });
    }
    if (instance.pendingCall) {
      const pending = instance.pendingCall, source = callMap.get(pending.oldCallId);
      if (source?.status !== 'queued' || source.ownerId !== root.id || instance.ownerId !== root.id ||
          source.instanceId === instance.id || !source.promotion?.id || source.promotion.instanceId !== instance.id ||
          pending.targetCallId !== undefined || pending.waitForAcceptedCallId !== source.promotion.waitForAcceptedCallId ||
          (pending.promotionId !== undefined && pending.promotionId !== source.promotion.id)) {
        orphanFacts.push({ type: 'invalid-pending-promotion', instanceId: instance.id });
      }
    }
  }
  for (const delivery of deliveries.filter(delivery => actionable.has(delivery.state))) {
    const call = delivery.callId ? callMap.get(delivery.callId) : null;
    const session = sessionMap.get(delivery.sessionId);
    const targetInstance = delivery.assignment?.instanceId ?? delivery.assignment?.targetInstanceId;
    if (!session || (delivery.callId && (!call || call.status === 'queued' || CALL_TERMINAL.has(call.status))) ||
        (call && session.instanceId && session.instanceId !== call.instanceId) ||
        (targetInstance && !instanceMap.has(targetInstance)) ||
        (delivery.assignment?.callId ?? null) !== (delivery.callId ?? null)) {
      orphanFacts.push({ type: 'orphan-delivery', deliveryId: delivery.id, callId: delivery.callId ?? null, sessionId: delivery.sessionId });
    }
  }
  for (const instance of instances.filter(instance => instance.status === 'creating')) {
    const pending = deliveries.some(delivery => actionable.has(delivery.state) &&
      (delivery.assignment?.instanceId === instance.id || delivery.assignment?.targetInstanceId === instance.id));
    if (!pending) orphanFacts.push({ type: 'creating-instance-without-pending-work', instanceId: instance.id });
  }
  const queuedCalls = [];
  for (const call of calls.filter(item => !CALL_TERMINAL.has(item.status))) {
    const instance = instanceMap.get(call.instanceId);
    if (!instance || call.ownerId !== instance.ownerId) orphanFacts.push({ type: 'call-owner-instance-mismatch', callId: call.id, instanceId: call.instanceId });
    if (call.status !== 'queued') continue;
    queuedCalls.push({ callId: call.id, instanceId: call.instanceId, ownerId: call.ownerId });
    if (call.promotion && instanceMap.get(call.promotion.instanceId)?.pendingCall?.oldCallId !== call.id) {
      orphanFacts.push({ type: 'orphan-promotion', callId: call.id });
    }
  }
  const activeCalls = calls.filter(call => call.status !== 'queued' && !CALL_TERMINAL.has(call.status)).map(call => {
    const pending = deliveries.filter(delivery => delivery.callId === call.id && actionable.has(delivery.state));
    const addressedRequest = requests.some(request => request.status === 'open' && request.assignment?.callId === call.id);
    const liveBusy = root.members ? [...root.members.values()].some(member => member.busy && member.assignment?.callId === call.id) : false;
    const waitingForReader = call.parallelRead?.branches?.some(b => {
      const child = callMap.get(b.attempts.at(-1));
      return child?.parentCallId === call.id && !CALL_TERMINAL.has(child.status);
    });
    const blocked = pending.length === 0 && !addressedRequest && !liveBusy && !waitingForReader;
    if (blocked) orphanFacts.push({ type: 'active-call-without-pending-work', callId: call.id, instanceId: call.instanceId });
    return { callId: call.id, instanceId: call.instanceId, ownerId: call.ownerId, status: call.status,
      queuedDeliveryIds: pending.filter(delivery => delivery.state === 'queued').map(delivery => delivery.id),
      unconfirmedDeliveryIds: pending.filter(delivery => unresolved.has(delivery.state)).map(delivery => delivery.id),
      waitingForRequest: addressedRequest, liveBusy, blocked };
  });
  const unconfirmedDeliveries = deliveries.filter(delivery => unresolved.has(delivery.state)).map(delivery => ({ deliveryId: delivery.id, sessionId: delivery.sessionId, callId: delivery.callId ?? null, state: delivery.state, purpose: delivery.assignment?.purpose ?? null }));
  const reasons = [];
  if (record.pauseReason) reasons.push(record.pauseReason);
  if (!record.enabled) reasons.push('Root is disabled; recovery does not re-enable it');
  if (unconfirmedDeliveries.length) reasons.push('Sent or unconfirmed deliveries may already have produced external effects; never replay automatically');
  if (orphanFacts.length) reasons.push('Registry contains unresolved ownership, delivery or active-call facts');
  const facts = { rootId: root.id, paused: record.paused === true, enabled: record.enabled === true, reasons, unconfirmedDeliveries, activeCalls, queuedCalls, orphanFacts,
    // Recent recoveries stay visible so a later turn can see which child calls
    // survived an abandoned parent instead of rediscovering them by hand.
    recoveries: (record.recoveries ?? []).slice(-5),
    canResumeQueued: record.enabled === true && unconfirmedDeliveries.length === 0 && orphanFacts.length === 0 };
  return { ...facts, issues: workIssues(root.id, record, facts, supervision) };
}

/**
 * Pure explicit recovery proposal. The runtime must execute it under root serial
 * authorization, cancel live/ledger work, persist terminal outcomes, then inspect
 * again before unpausing. `sent` is never turned back into `queued` by this API.
 */
export function recoveryPlan(root, { actorId, decision, callId, deliveryId, reason } = {}) {
  text(actorId, 'actorId');
  assert(actorId === root?.id, 'Only the exact root Coordinator may recover this root');
  assert(['resume-queued', 'abandon-call', 'abandon-delivery'].includes(decision), 'Invalid root recovery decision');
  text(reason, 'Recovery reason');
  const facts = inspectRecovery(root);
  if (decision === 'resume-queued') {
    assert(callId === undefined || callId === null, 'resume-queued does not select a call');
    assert(facts.canResumeQueued, `Cannot resume queued work: ${facts.reasons.join('; ') || 'unresolved host facts'}`);
    return { rootId: root.id, actorId, decision, reason, abandonCallIds: [], cancelDeliveryIds: [], cancelTaskIds: [], queryIds: [], resumeQueued: true, externalEffectsRolledBack: false };
  }
  if (decision === 'abandon-delivery') {
    text(deliveryId, 'deliveryId');
    assert(callId === undefined || callId === null, 'abandon-delivery selects a delivery, not a call');
    const delivery = root.record.deliveries.find(item => item.id === deliveryId);
    assert(delivery && actionable.has(delivery.state), 'Abandon requires an exact queued, sent or unconfirmed delivery');
    // A delivery that belongs to a live call must be settled through abandon-call,
    // so a partial delivery cannot leave an active call without a decision.
    if (delivery.callId) {
      const owning = root.record.moduleCalls.find(call => call.id === delivery.callId);
      assert(owning && CALL_TERMINAL.has(owning.status), 'Deliveries of active calls are abandoned through abandon-call');
    }
    const remaining = facts.unconfirmedDeliveries.filter(item => item.deliveryId !== deliveryId);
    const factsLeft = facts.orphanFacts.filter(fact => fact.deliveryId !== deliveryId);
    return { rootId: root.id, actorId, decision, reason, abandonCallIds: [], cancelDeliveryIds: [deliveryId],
      cancelTaskIds: delivery.assignment?.taskId ? [delivery.assignment.taskId] : [],
      queryIds: delivery.assignment?.queryId ? [delivery.assignment.queryId] : [],
      resumeQueued: facts.enabled && remaining.length === 0 && factsLeft.length === 0,
      externalEffectsRolledBack: false };
  }
  text(callId, 'callId');
  const calls = root.record.moduleCalls, selected = calls.find(call => call.id === callId);
  assert(selected && selected.ownerId === root.id, 'Abandon requires an exact root-owned call');
  assert(!CALL_TERMINAL.has(selected.status), 'Cannot abandon a completed call or rewrite historical output');
  const abandon = new Set([callId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const call of calls) if (abandon.has(call.parentCallId) && !CALL_TERMINAL.has(call.status) && !abandon.has(call.id)) { abandon.add(call.id); changed = true; }
  }
  const abandonCallIds = [...abandon];
  const cancelDeliveryIds = root.record.deliveries.filter(delivery => abandon.has(delivery.callId) && actionable.has(delivery.state)).map(delivery => delivery.id);
  const remainingUnconfirmed = facts.unconfirmedDeliveries.some(delivery => !abandon.has(delivery.callId));
  // Only the no-pending-work condition is resolved merely by settling a call.
  // Structural identity corruption needs separate repair, never an optimistic
  // unpause because one corrupted fact happened to mention the selected call.
  const unresolvedFacts = facts.orphanFacts.some(fact => !(fact.type === 'active-call-without-pending-work' && abandon.has(fact.callId)));
  const cancelTaskIds = [...new Set(root.record.deliveries
    .filter(delivery => abandon.has(delivery.callId) && delivery.assignment?.taskId)
    .map(delivery => delivery.assignment.taskId))];
  // Children that already reached a terminal status are not abandoned: their
  // results survive the parent call and must stay attributable to the abandoned
  // call instead of looking like fresh work.
  const survivingCallIds = calls
    .filter(call => call.parentCallId && abandon.has(call.parentCallId) && !abandon.has(call.id))
    .map(call => call.id);
  // Results that outlived the abandoned call: settled child calls keep their
  // billed output, so recovery hands them back instead of reporting total loss.
  const salvage = survivingCallIds.map(id => {
    const child = calls.find(call => call.id === id);
    if (!child?.result) return null;
    return { callId: id, instanceId: child.instanceId, status: child.status, acceptance: child.acceptance,
      ...(child.result.summary ? { summary: child.result.summary } : {}),
      outputs: clone(child.result.outputs ?? {}),
      ...(child.result.evidence?.length ? { evidence: clone(child.result.evidence).slice(0, 12) } : {}) };
  }).filter(Boolean);
  // Accepted work results are equally recoverable. Without this, a caller must
  // reconstruct them from worker transcripts after the parent call is abandoned.
  const workSalvage = [];
  for (const call of calls.filter(item => abandon.has(item.id))) {
    for (const assignment of call.assignments ?? []) {
      if (assignment.operation !== 'work' || assignment.status !== 'accepted') continue;
      const result = root.ledger?.getTask?.(assignment.taskId)?.result;
      if (!result) continue;
      workSalvage.push({ taskId: assignment.taskId, callId: call.id, status: assignment.status,
        ...(assignment.scope ? { scope: assignment.scope } : {}),
        ...(result.summary ? { summary: result.summary } : {}),
        outputs: businessOutputs(result.outputs ?? {}),
        ...(result.evidence?.length ? { evidence: clone(result.evidence).slice(0, 12) } : {}),
        ...(result.artifacts?.length ? { artifacts: clone(result.artifacts).slice(0, 12) } : {}) });
    }
  }
  return { rootId: root.id, actorId, decision, reason, abandonCallIds, cancelDeliveryIds, cancelTaskIds, survivingCallIds, salvage,
    ...(workSalvage.length ? { workSalvage } : {}),
    queryIds: [], resumeQueued: facts.enabled && !remainingUnconfirmed && !unresolvedFacts, externalEffectsRolledBack: false };
}

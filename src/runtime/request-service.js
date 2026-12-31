import { randomUUID } from 'node:crypto';
import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { clone } from '../store/canonical.js';
import { openWorkAssignment } from './assignments.js';

const PLAN_BUDGET = 'plan-revision-budget';

// Recompute from the pinned module and the live serial work slot, both at
// request and decision time. A free-form request must never create authority.
function revisionTarget(call, supervisor, assignment, limit, ownerId) {
  if (supervisor.role !== ROLE.Supervisor || assignment?.purpose !== 'call' ||
      supervisor.instanceId !== call.instanceId || assignment.taskId !== call.taskId || call.ownerId !== ownerId) {
    throw new Error('Only the assigned Supervisor can request a plan revision from this call owner');
  }
  if (call.planRevisionGrant) throw new Error('This call already received its one extra plan revision');
  const work = openWorkAssignment(call);
  if (call.status !== 'running' || call.reviewDeadlock || !Number.isSafeInteger(limit) || (call.planRevisions ?? 0) !== limit ||
      !(work?.status === 'awaiting-work' || (work?.status === 'awaiting-decision' && work.divergence))) {
    throw new Error('Plan revision approval requires exhausted revisions and a pending or blocked work result');
  }
  return { taskId: work.taskId, atRevision: limit };
}

/**
 * Bind ports to one root per operation. The caller owns serialization and saves.
 * requests and deliveries are live arrays; callRecord and getMember return live
 * records. notifyRoot, enqueue and failCall run synchronously. The cancellation,
 * queue drain and submission-only operations are awaited by the resolver.
 */
export async function submitRequest({
  rootId, requests, supervisorOf, instanceOwner, getMember, callRecord, getTask, notifyRoot, enqueue, maxPlanRevisions,
}, member, args) {
  if (typeof args.reason !== 'string' || !args.reason.trim()) throw new Error('Request reason required');
  const assignment = member.assignment;
  // Governance seats report to their group's Supervisor, not the instance owner.
  const supervisor = member.instanceId ? supervisorOf(member.instanceId) : null;
  const ownerId = member.role === ROLE.Supervisor ? instanceOwner(member.instanceId) : supervisor?.id ?? member.ownerId;
  const request = {
    id: `request-${randomUUID()}`, from: member.id, to: ownerId, type: args.type ?? 'clarification', reason: args.reason,
    evidence: args.evidence ?? [], options: args.options ?? [], assignment: clone(assignment), status: 'open', createdAt: Date.now(),
  };
  if (request.type === 'review-deadlock') {
    const call = callRecord(assignment.callId);
    if (!call.reviewDeadlock) throw new Error('There is no exhausted review budget to escalate for this call');
    request.clauses = clone(call.reviewDeadlock.clauses ?? []);
    request.escalations = [{ from: member.id, to: ownerId, at: Date.now(), decision: 'escalate' }];
  }
  if (request.type === PLAN_BUDGET) {
    const call = callRecord(assignment.callId);
    request.planRevision = revisionTarget(call, member, assignment, maxPlanRevisions(call.instanceId), ownerId);
    if (requests.some(r => r.type === PLAN_BUDGET && r.assignment?.callId === call.id && r.status === 'open')) {
      throw new Error('A plan revision request is already open for this call');
    }
    request.options = ['approve', 'reject'];
  }
  const owner = ownerId === rootId ? null : getMember(ownerId);
  let ownerCall = null;
  if (owner) {
    // Only a child-call request crosses to the parent call. Work, provision and
    // review requests inside the same group retain their current call.
    const call = callRecord(assignment.callId);
    ownerCall = owner.instanceId === call.instanceId ? call : call.parentCallId ? callRecord(call.parentCallId) : null;
  }
  if (request.type === PLAN_BUDGET && ownerId !== rootId && !ownerCall) throw new Error('Plan revision owner is unavailable');
  requests.push(request);
  if (ownerCall) {
    const task = getTask(ownerCall.taskId);
    request.ownerCallId = ownerCall.id;
    request.ownerTaskId = task.id;
    enqueueRequest(enqueue, owner, ownerCall, task, request);
  } else {
    request.to = rootId;
    notifyRoot(member.id, { purpose: 'request', ...requestPayload(request) });
  }
  return { requestId: request.id, status: 'open' };
}

function requestPayload({ id, type, reason, evidence, options, planRevision }) {
  return { requestId: id, type, reason, evidence, options,
    ...(planRevision ? { details: { ...planRevision, approve: 'One extra revision for this work item only', reject: 'Cancel this call' } } : {}) };
}

function enqueueRequest(enqueue, owner, call, task, request) {
  enqueue(owner, {
    purpose: 'call', callId: call.id, instanceId: call.instanceId, taskId: task.id, revision: task.revision, hash: task.hash,
  }, { objective: call.objective, inputs: { request: requestPayload(request) } });
}

/** Cancel only older responses for this exact call/session, not work deliveries. */
export function supersedeResponseDeliveries(deliveries, member, callId) {
  if (!member || !callId) return;
  const stale = (deliveries ?? []).filter(delivery => delivery.sessionId === member.id &&
    delivery.callId === callId && delivery.kind === 'response' && DELIVERY_PENDING.has(delivery.state));
  for (const delivery of stale) {
    delivery.state = 'cancelled';
    delivery.cancelledAt = Date.now();
    delivery.failure = 'Superseded by a newer response';
    if (member.busy && member.deliveryId === delivery.id) {
      try { member.row?.agent?.cancel?.({ kind: 'hook', reason: 'Superseded by a newer Coordinator response' }); } catch { /* best effort */ }
      member.busy = false;
      member.submitted = false;
      member.assignment = null;
      member.deliveryId = null;
    }
  }
}

function escalateDeadlock({ rootId, instanceOwner, getMember, callRecord, getTask, requests, notifyRoot, enqueue }, member, request) {
  if (member.role !== ROLE.Supervisor) throw new Error('Only a Supervisor can escalate a review deadlock further; the Coordinator must decide with the user');
  const ownerId = instanceOwner(member.instanceId);
  const forwarded = {
    id: `request-${randomUUID()}`, from: member.id, to: ownerId, type: 'review-deadlock', reason: request.reason,
    evidence: clone(request.evidence ?? []), options: clone(request.options ?? []), clauses: clone(request.clauses ?? []),
    assignment: clone(member.assignment), status: 'open', escalatedFrom: request.id,
    escalations: [...(request.escalations ?? []), { from: member.id, to: ownerId, at: Date.now(), decision: 'escalate' }],
  };
  requests.push(forwarded);
  request.status = 'escalated';
  request.decision = 'escalate';
  if (ownerId === rootId) {
    notifyRoot(member.id, { purpose: 'request', ...requestPayload(forwarded) });
  } else {
    const owner = getMember(ownerId);
    const callId = owner.instanceId === forwarded.assignment.instanceId
      ? forwarded.assignment.callId : callRecord(forwarded.assignment.callId).parentCallId;
    const parent = callRecord(callId);
    enqueueRequest(enqueue, owner, parent, getTask(parent.taskId), forwarded);
  }
  return { requestId: request.id, status: 'escalated', escalatedRequestId: forwarded.id };
}

// A grant spends one round of the caller's budget rather than extending forever.
function chargeParent(callRecord, member) {
  if (member.role === ROLE.Supervisor && member.assignment?.callId) {
    const parent = callRecord(member.assignment.callId);
    parent.rejections = (parent.rejections ?? 0) + 1;
  }
}

/** Resolve only an open request addressed to the caller's authoritative owner ID. */
export async function resolveRequest(ports, member, args) {
  const { rootId, requests, ownerOf, getMember, callRecord, cancelCall, failCall, drainQueuedCalls,
    releaseSubmissionOnly, recordRelease, deliveries, enqueue } = ports;
  const request = requests.find(item => item.id === args.requestId);
  if (!request || request.to !== ownerOf(member) || request.status !== 'open') throw new Error('Request is not addressed to caller');
  const recipient = getMember(request.from);
  if (!recipient || recipient.rootId !== rootId) throw new Error('Request recipient is no longer live');
  if (request.assignment.callId) {
    const call = callRecord(request.assignment.callId);
    if (CALL_TERMINAL.has(call.status) || call.status === 'cancel-requested') throw new Error('Request call is no longer active');
  }
  // Free-form requests already stored by older versions have no pinned target;
  // even if named like this feature, they remain plain non-authorizing requests.
  if (request.type === PLAN_BUDGET && request.planRevision) return resolveRevision(ports, member, recipient, request, args);
  let responseAssignment = request.assignment;
  if (request.type === 'parallel-read-stopped' && member.role === ROLE.Coordinator &&
      request.assignment.callId && callRecord(request.assignment.callId).parallelRead?.stopped) {
    // No decision, including an approval, can buy another attempt or substitute
    // for the two accepted readings. Close the stopped tree, not a new turn.
    if (!['cancel', 'reject', 'abandon'].includes(args.decision)) throw new Error('Stopped parallel read: cancel the parent call or resolve with decision=cancel; start a new call to continue');
    await cancelCall(member, request.assignment.callId, args.note || 'Closed stopped parallel read');
    request.status = 'resolved'; request.decision = args.decision; request.note = args.note ?? '';
    return { requestId: request.id, status: 'resolved', callId: request.assignment.callId, action: 'cancelled' };
  }
  if (request.type === 'review-deadlock') {
    const call = callRecord(request.assignment.callId);
    if (args.decision === 'escalate') return escalateDeadlock(ports, member, request);
    // The Coordinator may phrase a grant as e.g. "approve-option-A".
    if (/^(approve|grant)/i.test(String(args.decision ?? ''))) {
      delete call.reviewDeadlock;
      call.reviewRejections = 0;
      call.reviewGrants = (call.reviewGrants ?? 0) + 1;
      responseAssignment = { ...request.assignment, escalationGranted: true };
      chargeParent(callRecord, member);
    } else if ((args.decision === 'abandon' || args.decision === 'reject') && !CALL_TERMINAL.has(call.status)) {
      await cancelCall({ id: call.ownerId, role: call.ownerId === rootId ? ROLE.Coordinator : ROLE.Supervisor },
        call.id, args.note?.trim() || 'Review deadlock abandoned by the owning Supervisor');
    }
  }
  if (request.type === 'rejection-budget') {
    const child = callRecord(request.assignment.callId);
    if (args.decision === 'approve') {
      child.rejections = 0;
      chargeParent(callRecord, member);
    } else if (!CALL_TERMINAL.has(child.status)) {
      failCall(child);
      await drainQueuedCalls();
    }
  }
  if (request.type === 'handoff-blocked' && /^(approve|grant|release)/i.test(String(args.decision ?? '')) && recipient.submissionOnly) {
    // Release the existing assignment's lockdown without replaying work.
    await releaseSubmissionOnly(recipient);
    recordRelease({ at: Date.now(), requestId: request.id, sessionId: recipient.id,
      callId: request.assignment?.callId ?? null, releasedBy: member.id });
  }
  let provisionCall = null;
  if (request.assignment?.purpose === 'provision' && request.assignment.callId && request.type !== 'review-deadlock') {
    try { provisionCall = callRecord(request.assignment.callId); } catch { provisionCall = null; }
  }
  const sender = { id: member.id, role: member.role };
  const decision = { requestId: request.id, decision: args.decision, note: args.note ?? '' };
  if (provisionCall) {
    // Redeliver the same approved provision task, carrying the answer as data.
    enqueue(recipient, responseAssignment, {
      objective: provisionCall.objective, inputs: { requestDecision: decision },
      constraints: provisionCall.constraints, acceptance: provisionCall.acceptanceCriteria,
    }, 'call', sender);
  } else {
    supersedeResponseDeliveries(deliveries, recipient, responseAssignment.callId);
    enqueue(recipient, responseAssignment, decision, 'response', sender);
  }
  request.status = 'resolved';
  request.decision = args.decision;
  request.note = args.note ?? '';
  if (member.role === ROLE.Coordinator) request.resolvedByUser = true;
  return { requestId: request.id, status: 'resolved' };
}

async function resolveRevision(ports, member, recipient, request, { decision, note = '' }) {
  if (!['approve', 'reject'].includes(decision)) throw new Error('Plan revision requires approve or reject (cancel this call)');
  const call = ports.callRecord(request.assignment.callId);
  if (call.parentCallId && (member.role !== ROLE.Supervisor || member.assignment?.callId !== call.parentCallId ||
      request.ownerCallId !== call.parentCallId)) throw new Error('Only the active parent Supervisor can resolve this request');
  const target = revisionTarget(call, recipient, request.assignment, ports.maxPlanRevisions(call.instanceId), request.to);
  if (target.taskId !== request.planRevision?.taskId || target.atRevision !== request.planRevision.atRevision) {
    throw new Error('Stale plan revision request: pending work changed');
  }
  const resolvedAt = Date.now();
  const receipt = { requestId: request.id, type: request.type, decision, callId: call.id, taskId: target.taskId };
  if (decision === 'reject') {
    // Cancellation already revokes all deliveries to the child. Never enqueue
    // another response to it, but let a waiting parent settle its own work.
    await ports.cancelCall(member, call.id, note.trim() || 'Owner rejected the extra plan revision');
    if (call.parentCallId) {
      const parent = ports.callRecord(call.parentCallId);
      if (!CALL_TERMINAL.has(parent.status) && parent.status !== 'cancel-requested') {
        ports.enqueue(member, member.assignment, { objective: parent.objective,
          inputs: { childCallId: call.id, requestDecision: receipt, childStatus: call.status } });
      }
    }
  } else {
    const inputs = { type: request.type, taskId: target.taskId, planRevisions: target.atRevision, maxPlanRevisions: target.atRevision + 1 };
    ports.enqueue(recipient, request.assignment, { requestId: request.id, decision, note, inputs }, 'response',
      { id: member.id, role: member.role });
    call.planRevisionGrant = { ...target, requestId: request.id, approvedBy: member.id, approvedAt: resolvedAt };
  }
  Object.assign(request, { status: 'resolved', decision, note, resolvedAt, resolvedBy: member.id });
  return { ...receipt, status: 'resolved' };
}

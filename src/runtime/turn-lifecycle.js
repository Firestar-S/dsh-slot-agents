import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { moduleLimits } from '../module/spec.js';
import { assignmentForTask, unsettledWorkAssignments, workAssignments } from './assignments.js';
import {
  HANDOFF_ACTIONS, HANDOFF_OUTCOMES, armCorrection, clearCorrection, classifyHandoff, handoffRetryReminder,
  isModelFormatError, retryModeFor, submissionToolsFor,
} from './handoff-policy.js';
import { compactDiagnosis, diagnoseToolCall, failedToolCallFromMember } from './json-repair.js';
import { correctionEvidence } from './retry-evidence.js';

/** Host visibility is best effort. Runtime authorization still enforces the
 * exact retry window, even if the Host could not hide native tools. */
export async function setSubmissionOnly(record, member, enabled, executed, setHostRestriction) {
  if (member.role !== ROLE.Coordinator && typeof setHostRestriction === 'function') {
    try {
      await setHostRestriction(member.row, enabled);
    } catch (error) {
      record.submissionOnlyFailures ??= [];
      record.submissionOnlyFailures.push({
        at: Date.now(), sessionId: member.id, enabled, error: String(error.message ?? error).slice(0, 500),
      });
    }
  }
  member.submissionOnly = enabled;
  member.submissionTools = enabled ? submissionToolsFor(member.role, executed ?? member.turnToolNames ?? []) : null;
  return true;
}

/** A pending continuation will re-deliver work. Its Supervisor may end the
 * current turn without a handoff; the first matching reason is audited. */
export function awaitingSupervisor(record, memberId, call) {
  if (!call) return null;
  if ((record.moduleCalls ?? []).some(item => item.parentCallId === call.id && !CALL_TERMINAL.has(item.status))) return 'child-calls';
  if (unsettledWorkAssignments(call).length) return 'work-assignment';
  if ((record.requests ?? []).some(request => request.status === 'open' && request.to === memberId)) return 'request';
  if ((record.queries ?? []).some(query => query.status === 'searching' && query.callId === call.id)) return 'clerk-query';
  const deliveries = record.deliveries ?? [];
  if (call.parallelRead && deliveries.some(d => d.state === 'queued' && d.sessionId === memberId &&
      d.callId === call.id && d.payload?.inputs?.childCallId)) return 'child-calls';
  const creating = (record.moduleInstances ?? []).filter(instance => instance.status === 'creating' && instance.ownerId === memberId);
  if (creating.some(instance => deliveries.some(delivery => DELIVERY_PENDING.has(delivery.state) &&
    (delivery.assignment?.instanceId === instance.id || delivery.assignment?.targetInstanceId === instance.id)))) return 'instance-creating';
  if (deliveries.some(delivery => DELIVERY_PENDING.has(delivery.state) && delivery.sessionId !== memberId &&
    (delivery.callId === call.id || delivery.assignment?.callId === call.id))) return 'review-or-provision';
  return null;
}

// Settled work permits a report reminder; it does not prove the objective is
// complete. The retry can still submit a new plan.
function readyForReport(record, call, awaiting) {
  if (!call || awaiting) return false;
  if (call.parallelRead) return !call.parallelRead.stopped && call.parallelRead.branches.length === 2 &&
    call.parallelRead.branches.every(b => record.moduleCalls.some(c => c.id === b.attempts.at(-1) && c.parentCallId === call.id && c.acceptance === 'accepted'));
  const children = (record.moduleCalls ?? []).filter(item => item.parentCallId === call.id);
  return children.every(child => CALL_TERMINAL.has(child.status) && (child.status !== 'succeeded' || child.acceptance === 'accepted')) &&
    (children.length > 0 || workAssignments(call).length > 0) && unsettledWorkAssignments(call).length === 0 &&
    !(record.requests ?? []).some(request => request.assignment?.callId === call.id && request.status === 'open');
}

/** Capture the outcome against the original assignment, before acknowledging
 * the delivery, releasing the seat or adding a retry to the queue. */
function inspectTurn(member, event, ports) {
  const { record, registry } = ports;
  const submitted = member.submitted === true;
  const delivery = record.deliveries.find(item => item.id === member.deliveryId);
  const callId = member.assignment?.callId;
  const cancelling = Boolean(callId && ['cancel-requested', 'cancelled'].includes(registry.callRecord(callId).status));
  const retryCount = delivery?.retryCount ?? 0;
  const turnError = !submitted && event.data?.reason?.kind === 'error' ? event.data.reason.error : null;
  // The Host's INVALID_TOOL_ARGUMENTS message embeds the entire raw payload.
  const invalidArgs = turnError?.code === 'INVALID_TOOL_ARGUMENTS';
  const failure = invalidArgs ? 'INVALID_TOOL_ARGUMENTS' : turnError ? String(turnError.message ?? turnError).slice(0, 2000) : null;
  if (failure && delivery) delivery.failure = failure;
  const cleanStop = !turnError && event.data?.reason?.kind === 'completed';
  const replanning = Boolean(member.replanNeeded && !submitted && !cancelling && callId);
  const supervisorCall = member.role === ROLE.Supervisor && callId ? registry.callRecord(callId) : null;
  const awaiting = awaitingSupervisor(record, member.id, supervisorCall);
  const reportReady = readyForReport(record, supervisorCall, awaiting);
  const decision = classifyHandoff({
    role: member.role, submitted, cancelling, handoffFailure: member.handoffFailure,
    replanning, awaiting, delivery, retries: retryCount, turnError, cleanStop,
  });
  const formatError = invalidArgs || isModelFormatError(turnError);
  // Invalid JSON is rejected before the tool runs. Diagnose the durable attempt
  // but never echo the full attempted payload into a retry or its audit record.
  const correction = invalidArgs && decision.action === HANDOFF_ACTIONS.RETRY && member.role === ROLE.Agent
    ? correctionEvidence(member, delivery, event, ports) : null;
  const diagnosis = formatError && !invalidArgs ? diagnoseToolCall(failedToolCallFromMember(member), turnError) : null;
  return {
    submitted, delivery, callId, cancelling, retryCount, failure, replanning,
    supervisorCall, awaiting, reportReady, decision, formatError, diagnosis, correction,
  };
}

function closeDelivery(member, turn, record) {
  const { delivery, decision, cancelling, submitted, replanning, failure, supervisorCall, awaiting } = turn;
  const failedRole = decision.action === HANDOFF_ACTIONS.SETTLE ? member.role : null;
  if (delivery) {
    const failed = [ROLE.Clerk, ROLE.Reviewer, ROLE.Agent, ROLE.Supervisor, ROLE.Provisioner].includes(failedRole);
    delivery.state = cancelling || member.handoffFailure || decision.action === HANDOFF_ACTIONS.RETRY || failed
      ? 'cancelled' : (submitted || replanning) ? 'acknowledged' : 'unconfirmed';
  }
  const query = failedRole === ROLE.Clerk ? record.queries?.find(item => item.id === member.assignment?.queryId) : null;
  if (query) {
    query.status = 'failed';
    query.result = {
      status: 'incomplete', summary: failure ? `Clerk failed before a typed report: ${failure}` : 'Clerk ended without a typed report',
      sources: [], coverage: [],
    };
  }
  member.busy = false;
  if (decision.action === HANDOFF_ACTIONS.YIELD && delivery) {
    delivery.state = 'acknowledged';
    record.supervisorYields ??= [];
    record.supervisorYields.push({ at: Date.now(), sessionId: member.id, callId: supervisorCall.id, deliveryId: delivery.id, waitingFor: awaiting });
    if (record.supervisorYields.length > 50) record.supervisorYields.shift();
  }
  return { failedRole, query };
}

const token = task => ({ revision: task.revision, hash: task.hash });

function enqueueContinuation(enqueue, recipient, call, task, inputs) {
  enqueue(recipient, { purpose: 'call', callId: call.id, instanceId: call.instanceId, taskId: task.id, ...token(task) }, {
    objective: call.objective, inputs, constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract,
  });
}

async function retryHandoff(member, turn, { record, setSubmissionOnly, enqueue }) {
  const { delivery, retryCount, formatError, reportReady, diagnosis, correction } = turn;
  if (!correction) await setSubmissionOnly(true, member.turnToolNames ?? []);
  const reminder = correction
    ? `The first ${correction.tool} arguments lacked a final closing brace. No tool ran. You may correct that JSON once for the exact same tool and arguments only. Never guess a missing value. If unsure, submit_request; otherwise submit_result with provenance {"retried":1,"note":"corrected JSON"} after checking the result.`
    : handoffRetryReminder({ role: member.role, formatError, reportReady, diagnosis });
  const kind = delivery.kind ?? 'call';
  // Only a Supervisor call becomes a short continuation. Responses and Clerk
  // deliveries must retain their original payload schema and sender.
  const payload = member.role === ROLE.Supervisor && kind === 'call'
    ? { objective: 'Continue the current call: submit its missing typed handoff; do not redo completed work.',
        inputs: { handoffReminder: { reason: reportReady ? 'report-ready' : 'missing-terminal-handoff', callId: delivery.callId ?? null } } }
    : (delivery.payload ?? delivery.envelope?.payload ?? {});
  const restriction = correction ? { correctionTool: correction.tool } : { submissionOnly: true };
  const next = enqueue(member, { ...delivery.assignment, retried: retryCount + 1, ...restriction }, payload, kind,
    delivery.envelope?.header ? { id: delivery.envelope.header.from.id, role: delivery.envelope.header.from.role } : undefined);
  if (correction) armCorrection(member, next, correction);
  next.reminder = reminder;
  next.retryCount = retryCount + 1;
  record.retries ??= [];
  record.retries.push({
    at: Date.now(), sessionId: member.id, role: member.role, callId: delivery.callId ?? null,
    attempt: retryCount + 1, ...(correction ? { mode: 'argument-correction', tool: correction.tool } : { mode: retryModeFor({ role: member.role, reportReady }) }),
    ...(diagnosis ? { diagnosis: compactDiagnosis(diagnosis) } : {}),
  });
}

function pauseRoot(reason, { record, announcePause }) {
  record.paused = true;
  record.pauseReason = reason;
  announcePause(reason);
}

function supervisorFailed(member, { supervisorCall: call, reportReady, failure, retryCount, diagnosis }, ports) {
  // Without a call there is no safe local pause target.
  if (!call) return pauseRoot(`${member.role} ended without a typed handoff`, ports);
  const { pauseCall, record, notify } = ports;
  pauseCall(call, {
    kind: reportReady ? 'report-submission-failed' : 'supervisor-handoff-failed',
    reason: failure ?? 'Supervisor ended without a typed handoff',
  });
  const note = reportReady
    ? `The Supervisor could not submit the final report after a submission-only retry: ${failure ?? 'no typed handoff'}. The call is paused; inspect_recovery then abandon or replace it. Other work continues; nothing was replayed.`
    : `The Supervisor ended without a typed handoff after a submission-only retry: ${failure ?? 'no typed handoff'}. The call is paused; inspect_recovery then abandon or replace it. Other work continues; nothing was replayed.`;
  const entry = { at: Date.now(), sessionId: member.id, callId: call.id, failure: failure ?? null, retries: retryCount };
  if (reportReady) {
    record.reportFailures ??= [];
    record.reportFailures.push({ ...entry, ...(diagnosis ? { diagnosis: compactDiagnosis(diagnosis) } : {}) });
  } else {
    record.handoffFailures ??= [];
    record.handoffFailures.push(entry);
  }
  notify({ purpose: 'call-paused', callId: call.id, instanceId: call.instanceId, note });
}

async function provisionerFailed(member, { delivery, failure }, { record, ledger, rootId, pauseCall, resumeSupervisor, notify }) {
  const assignment = delivery?.assignment ?? member.assignment ?? {};
  const message = failure ?? 'Provisioner ended without a typed handoff';
  const call = assignment.callId ? record.moduleCalls.find(item => item.id === assignment.callId) : null;
  if (call) {
    pauseCall(call, { kind: 'provision-handoff-failed', reason: message });
    record.provisionFailures ??= [];
    record.provisionFailures.push({ at: Date.now(), sessionId: member.id, callId: call.id, instanceId: call.instanceId, message });
    notify({ purpose: 'call-paused', callId: call.id, instanceId: call.instanceId,
      note: `Provisioning for this call did not hand off: ${message}. The call is paused; inspect_recovery then abandon or replace it. Other work continues; nothing was replayed.` });
    return;
  }
  // Bare instantiation: settle provisioning so retry_instantiation can run.
  const instanceId = assignment.instanceId ?? assignment.targetInstanceId;
  const instance = instanceId ? record.moduleInstances.find(item => item.id === instanceId) : null;
  if (instance) {
    instance.provisionFailures ??= [];
    instance.provisionFailures.push({ at: Date.now(), message });
  }
  const pending = ledger.listTasks().filter(task => task.definition.context?.instanceId === instanceId &&
    !['completed', 'cancelled', 'archived'].includes(task.status));
  for (const task of pending) {
    await ledger.cancelTask(task.id, { reason: message, actorId: rootId }).catch(() => {});
  }
  member.handoffFailure = message;
  const notice = { instanceId, alias: instance?.alias ?? null, error: message };
  const callId = pending.map(task => task.definition.context?.callId).find(Boolean);
  let resumed = false;
  if (callId) {
    try { resumed = resumeSupervisor(callId, { instanceFailed: notice }); }
    catch { resumed = false; }
  }
  if (!resumed) notify({ purpose: 'instance-failed', ...notice });
}

function releaseAgent(member, callId) {
  member.lastCallId = callId ?? member.lastCallId ?? null;
  member.lastCallAt = Date.now();
  member.callId = null;
}

async function agentFailed(member, { delivery, failure, retryCount }, ports) {
  const { record, registry, ledger, getMember, setAssignmentStatus, enqueue, notify } = ports;
  const assignment = delivery?.assignment ?? member.assignment;
  const failureText = failure ?? 'Agent ended without a typed handoff';
  releaseAgent(member, assignment?.callId);
  record.agentFailures ??= [];
  record.agentFailures.push({ at: Date.now(), sessionId: member.id, taskId: assignment?.taskId ?? null,
    callId: assignment?.callId ?? null, failure: failureText, retries: retryCount });
  const call = assignment?.callId ? registry.callRecord(assignment.callId) : null;
  if (!call) {
    notify({ purpose: 'work-failed', taskId: assignment?.taskId ?? null, note: `${failureText}. No work was replayed.` });
    return;
  }
  const indexed = assignmentForTask(call, assignment.taskId);
  const planned = Boolean(indexed && ['planned', 'working', 'awaiting-work'].includes(indexed.status));
  if (planned) {
    try {
      const task = ledger.getTask(assignment.taskId);
      await ledger.supersedeTask(task.id, token(task), { reason: 'Agent ended without a typed handoff' });
    } catch { /* the task was already settled */ }
    setAssignmentStatus(call, indexed, 'superseded');
    indexed.superseded = { reason: 'agent-handoff-failed', at: Date.now(), failure: failureText, retries: retryCount };
    call.planRevisions = (call.planRevisions ?? 0) + 1;
    call.planHistory ??= [];
    call.planHistory.push({ revision: call.planRevisions, taskId: assignment.taskId, reason: 'agent-handoff-failed',
      adjustment: '', failure: failureText, at: Date.now() });
  }
  // The dispatch target planned the work; the owner may be the Coordinator.
  const limits = moduleLimits(registry.instance(call.instanceId).module);
  const callTask = ledger.getTask(call.taskId);
  const planner = getMember(callTask.dispatch?.agentId ?? callTask.boundAgentId);
  if (planned && planner?.role === ROLE.Supervisor && (call.planRevisions ?? 0) < limits.maxPlanRevisions) {
    enqueueContinuation(enqueue, planner, call, callTask, {
      workFailed: { taskId: assignment.taskId, reason: failureText, retries: retryCount,
        planRevisions: call.planRevisions, maxPlanRevisions: limits.maxPlanRevisions },
    });
  } else {
    ports.pauseCall(call, { kind: 'agent-handoff-failed' });
    notify({ purpose: 'call-paused', callId: call.id, instanceId: call.instanceId,
      note: `${failureText}. The call is paused; inspect_recovery then abandon or replace it. Other calls continue; nothing was replayed or rolled back.` });
  }
}

// No verdict means a validating child never started. Release only that child
// and cancel queued reviews targeting it, not unrelated deliveries.
function failReviewedChild(assignment, failure, { registry, record, stopMonitor }) {
  if (assignment?.operation !== 'call' || !assignment.targetCallId) return null;
  let failedChild = null;
  try {
    const child = registry.callRecord(assignment.targetCallId);
    if (child.status === 'validating') {
      registry.transition(child.id, child.ownerId, 'failed');
      stopMonitor(child);
      child.reviewFailure = { reason: 'reviewer-failed', feedback: failure ?? 'Reviewer failed before a verdict', at: Date.now() };
      failedChild = child.id;
    }
    for (const pending of record.deliveries) {
      if (pending.state === 'queued' && pending.assignment?.targetCallId === child.id) pending.state = 'cancelled';
    }
  } catch { /* already settled */ }
  return failedChild;
}

async function reviewerFailed(member, { delivery, failure, retryCount }, ports) {
  const { record, rootId, registry, ledger, getMember, setAssignmentStatus, enqueue, notify } = ports;
  const assignment = delivery?.assignment ?? member.assignment;
  const owner = getMember(assignment?.ownerId);
  record.reviewFailures ??= [];
  record.reviewFailures.push({ at: Date.now(), reviewSessionId: member.id, taskId: assignment?.taskId ?? null,
    callId: assignment?.callId ?? null, failure: failure ?? null, retries: retryCount });
  // Release the slot before notifying the Supervisor so it can resubmit.
  if (assignment?.callId) {
    const call = registry.callRecord(assignment.callId);
    if (assignment.operation === 'report') call.pendingReport = null;
    const indexed = assignmentForTask(call, assignment.taskId);
    if (indexed && ['planned', 'awaiting-decision'].includes(indexed.status)) setAssignmentStatus(call, indexed, 'rejected');
    try {
      const task = ledger.getTask(assignment.taskId);
      if (['draft', 'approved'].includes(task.status)) {
        await ledger.cancelTask(task.id, { reason: 'Reviewer failed before a verdict', actorId: rootId });
      }
    } catch { /* already settled */ }
  }
  const failedChild = failReviewedChild(assignment, failure, ports);
  if (owner && assignment?.callId) {
    const call = registry.callRecord(assignment.callId);
    enqueueContinuation(enqueue, owner, call, ledger.getTask(call.taskId), {
      reviewFailed: { taskId: assignment.taskId, operation: assignment.operation,
        targetCallId: assignment.targetCallId ?? null, failedChildCallId: failedChild,
        reason: failure ?? 'Reviewer ended without a typed handoff', retries: retryCount },
    });
  } else {
    notify({ purpose: 'review-failed', taskId: assignment?.taskId ?? null,
      note: failure ?? 'Reviewer ended without a typed handoff; no work was replayed.' });
  }
}

/** Caller owns per-root serialization, Secretary handling, queue drain, save
 * and kick. The callbacks here are bound to one root and (for notify, revoke
 * and submission restrictions) this member. No callback receives a runtime. */
export async function finishRoleTurn(member, event, ports) {
  const { record, registry, ledger, revokeMember, notify, resumeSupervisor } = ports;
  clearCorrection(member);
  const turn = inspectTurn(member, event, ports);
  const { failedRole, query } = closeDelivery(member, turn, record);
  const { decision, delivery, submitted, replanning, callId, cancelling, failure } = turn;
  if (replanning) {
    const call = registry.callRecord(callId);
    enqueueContinuation(ports.enqueue, member, call, ledger.getTask(call.taskId), {
      replan: member.replanNeeded.reason, feedback: member.replanNeeded.feedback,
    });
  }
  if (decision.action === HANDOFF_ACTIONS.RETRY) await retryHandoff(member, turn, ports);
  switch (failedRole) {
    case ROLE.Supervisor: supervisorFailed(member, turn, ports); break;
    case ROLE.Provisioner: await provisionerFailed(member, turn, ports); break;
    case ROLE.Agent: await agentFailed(member, turn, ports); break;
    case ROLE.Reviewer: await reviewerFailed(member, turn, ports); break;
  }
  if (decision.action === HANDOFF_ACTIONS.PAUSE_ROOT) {
    pauseRoot(decision.outcome === HANDOFF_OUTCOMES.HOST_ERROR
      ? `${member.role} Host error: ${failure ?? 'unknown'}`
      : `${member.role} ended without a typed handoff`, ports);
  }
  if (submitted && member.role === ROLE.Supervisor && member.callId) {
    const call = record.moduleCalls.find(item => item.id === member.callId);
    if (call && CALL_TERMINAL.has(call.status)) await revokeMember();
  }
  if (member.role === ROLE.Clerk) {
    const completed = record.queries?.some(item => item.id === member.assignment?.queryId && item.status === 'completed');
    if (completed || failedRole === ROLE.Clerk) await revokeMember();
    if (failedRole === ROLE.Clerk) {
      notify({ purpose: 'clerk-failed', queryId: query?.id ?? null,
        note: `${query?.result.summary ?? 'Clerk ended without a typed report'}. Ask again or continue without it; no work was replayed.` });
      if (query?.callId) resumeSupervisor(query.callId, { clerkReport: query.result });
    }
  }
  // The restriction belongs to the completed delivery, not a queued retry.
  if (member.submissionOnly && delivery?.assignment?.submissionOnly === true) await ports.setSubmissionOnly(false);
  member.assignment = null;
  member.submitted = false;
  delete member.handoffFailure;
  delete member.replanNeeded;
  if (cancelling && callId) {
    await ports.settleCancellation(callId);
    if (member.role === ROLE.Agent) releaseAgent(member, callId);
    else if (member.role === ROLE.Supervisor && member.callId) await revokeMember();
  }
}

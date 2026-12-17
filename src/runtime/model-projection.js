import { clone } from '../store/canonical.js';
import { latestWorkAssignment } from './assignments.js';

/** Upper bound on a Clerk report relayed to the Coordinator. The Clerk already
 * synthesizes; this only prevents one report from dominating the routing context. */
const CLERK_RESULT_RELAY_LIMIT = 6000;

/** Model-facing views. Signed state and dashboard diagnostics remain complete. */
export function businessOutputs(outputs = {}) {
  return Object.fromEntries(Object.entries(outputs).map(([name, binding]) => [name,
    binding?.kind === 'inline' ? clone(binding.value) : clone(binding)]));
}
export function resultView(result) {
  if (!result) return undefined;
  return { status: result.status, outputs: businessOutputs(result.outputs),
    ...(result.summary ? { summary: result.summary } : {}),
    ...(result.artifacts?.length ? { artifacts: clone(result.artifacts) } : {}),
    ...(result.evidence?.length ? { evidence: clone(result.evidence) } : {}),
    ...(result.attachments?.length ? { attachments: clone(result.attachments) } : {}),
    ...(result.workResults?.length ? { workResults: clone(result.workResults) } : {}),
    ...(result.reportPath ? { reportPath: result.reportPath } : {}) };
}
/** Lean roster for a descendant group the Coordinator does not own: enough to
 * identify and account for the team, never its transcripts or member contexts. */
export function descendantRoster(seats) {
  const byRole = {};
  for (const seat of seats) byRole[seat.role] = (byRole[seat.role] ?? 0) + 1;
  return { agents: seats.filter(seat => seat.role === 'Agent').map(seat => ({ id: seat.id, displayName: seat.displayName ?? null, position: seat.position ?? null,
    busy: Boolean(seat.busy), ...(seat.lastCallAt !== undefined ? { lastCallAt: seat.lastCallAt } : {}) })),
    roles: byRole };
}
export function instanceView(instance) {
  return { id: instance.id, alias: instance.alias, status: instance.status,
    ...(instance.moduleRef ? { module: clone(instance.moduleRef) } : {}),
    bindings: clone(instance.bindings), activeCallIds: clone(instance.activeCallIds), queuedCallIds: clone(instance.queuedCallIds ?? []),
    ...(instance.createdAt !== undefined ? { createdAt: instance.createdAt } : {}),
    ...(instance.calls ? { calls: instance.calls.map(({ id, status, acceptance, createdAt, startedAt, finishedAt }) => ({ id, status, acceptance,
      ...(createdAt !== undefined ? { createdAt } : {}), ...(startedAt !== undefined ? { startedAt } : {}), ...(finishedAt !== undefined ? { finishedAt } : {}) })) } : {}) };
}
/** Scheduling facts of one assignment, without authority or payload bulk. */
function assignmentTrace(assignment) {
  return { id: assignment.id, operation: assignment.operation, status: assignment.status,
    ...(assignment.position ? { position: assignment.position } : {}),
    ...(assignment.workerId ? { workerId: assignment.workerId } : {}),
    ...(assignment.taskId ? { taskId: assignment.taskId } : {}),
    ...(assignment.at !== undefined ? { at: assignment.at } : {}),
    ...(assignment.stateAt && Object.keys(assignment.stateAt).length ? { stateAt: clone(assignment.stateAt) } : {}) };
}
export function callView(call) {
  return { id: call.id, instanceId: call.instanceId, status: call.status, acceptance: call.acceptance,
    objective: call.objective,
    // Timing is part of the deliverable, not a detail: "did these two child calls
    // overlap?" and "was only one analyst ever active?" must be answerable from the
    // record instead of from a role's narration of what it did.
    ...(call.createdAt !== undefined ? { createdAt: call.createdAt } : {}),
    ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
    ...(call.finishedAt !== undefined ? { finishedAt: call.finishedAt } : {}),
    ...(call.acceptedAt !== undefined ? { acceptedAt: call.acceptedAt } : {}),
    ...(call.assignments?.length ? { assignments: call.assignments.map(assignmentTrace) } : {}),
    ...((latestWorkAssignment(call)?.witnessSessionId ?? call.witnessSessionId) ? { witness: { sessionId: latestWorkAssignment(call)?.witnessSessionId ?? call.witnessSessionId, position: latestWorkAssignment(call)?.position ?? null, taskId: latestWorkAssignment(call)?.taskId ?? null } } : {}),
    ...(call.readOnly ? { readOnly: true } : {}),
    ...(call.planRevisions ? { planRevisions: call.planRevisions } : {}),
    ...(call.reviewRejections ? { reviewRejections: call.reviewRejections } : {}),
    ...(call.reviewGrants ? { reviewGrants: call.reviewGrants } : {}),
    ...(call.pendingReport ? { pendingReport: true } : {}),
    ...(call.divergences?.length ? { divergences: clone(call.divergences) } : {}),
    ...(call.planHistory?.length ? { planHistory: clone(call.planHistory) } : {}),
    ...(call.result ? { result: resultView(call.result) } : {}) };
}
export function compactNotice(notice) {
  const value = clone(notice);
  if (value.purpose === 'module-result') {
    const result = value.result;
    // Coordinator is a router. Task details stay with the module and durable
    // record; an explicit inspect/Clerk recall is the only path to full output.
    value.result = { status: result?.status ?? 'succeeded', summary: 'Subordinate reports the call has finished.', details: 'Available on explicit request through inspect_call or Clerk history.' };
  }
  if (value.purpose === 'clerk-result' && value.result) {
    // The Coordinator is the only role that answers the user. A Clerk report is
    // already a concise authored synthesis; replace it only when it exceeds the
    // bounded relay budget, never with a placeholder (that produced an
    // information-free loop where the Coordinator kept re-querying).
    const { status, summary, sources } = value.result;
    const body = typeof summary === 'string' ? summary : '';
    const truncated = body.length > CLERK_RESULT_RELAY_LIMIT;
    value.result = { status, sources,
      summary: truncated ? `${body.slice(0, CLERK_RESULT_RELAY_LIMIT)}\n…[truncated ${body.length - CLERK_RESULT_RELAY_LIMIT} characters; request a narrower lookup]` : body,
      ...(truncated ? { summaryTruncated: true } : {}) };
  }
  return value;
}
export function assignmentView(assignment) {
  if (!assignment) return null;
  // Task revision/hash are Host-owned authority, never model arguments. The
  // opaque taskId is different: a Provisioner needs it to tell two legitimate
  // instantiation rounds apart from a replay of one consumed approval. Expose
  // it only on provision assignments, not on work/report assignments.
  const hidden = ['hash', 'revision', 'ownerId'];
  if (assignment.purpose !== 'provision') hidden.push('taskId');
  return Object.fromEntries(Object.entries(assignment).filter(([key]) => !hidden.includes(key)));
}

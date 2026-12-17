/** All work assignments in creation order; one call may have several.
 *
 * Hierarchy: User Task (routing/audit container) -> Call (one instance
 * invocation) -> Assignment (reviewed unit of work inside exactly one call).
 * A child project group is a separate Call with parentCallId, never an
 * assignment. Work assignments are serial (one open at a time); parallelism is
 * across calls/project groups, not across work assignments in one call.
 *
 * Serial means more than "not running at the same moment": a round also holds the
 * slot until the Supervisor decides on its result. `awaiting-work` is therefore
 * in-flight for scheduling purposes even though the executor seat has already been
 * released — see ModuleRuntime.pendingAcceptanceWork for the dispatch gate.
 */
export const workAssignments = call => (call.assignments ?? []).filter(assignment => assignment.operation === 'work');

/** The exact work assignment for a ledger task id. */
export const assignmentForTask = (call, taskId) => (call.assignments ?? []).find(assignment => assignment.taskId === taskId);

/** The latest work assignment, used only for summaries and witness lookup. */
export const latestWorkAssignment = call => workAssignments(call).at(-1) ?? null;

/** Work that is still in flight: planned, executing, or waiting for the
 * Supervisor to decide after an Agent reported a blocked/diverged plan. */
export const openWorkAssignment = call => workAssignments(call).find(assignment => ['planned', 'working', 'awaiting-work', 'awaiting-decision'].includes(assignment.status)) ?? null;

/** A blocked assignment waiting for revise_work. */
export const decidableWorkAssignment = call => workAssignments(call).find(assignment => assignment.status === 'awaiting-decision') ?? null;

/** Work assignments that still block reporting. A superseded plan is settled
 * history: its replacement must succeed, but it no longer holds the slot. */
export const unsettledWorkAssignments = call => workAssignments(call).filter(assignment => !['accepted', 'rejected', 'reported', 'superseded'].includes(assignment.status));

import { ROLE } from '../core/roles.js';
import { isDeepStrictEqual as equal } from 'node:util';

/**
 * Typed-handoff policy for one role turn.
 *
 * Every role turn must end with exactly one typed handoff (`submit_*`,
 * `query_clerk`, `call_module`, ...). A model can fail that contract in four
 * ways: it answers in prose, its tool-call JSON is truncated/invalid, the Host
 * raises a real infrastructure error, or the handoff is rejected by validation.
 *
 * This module names the decision once, so the runtime never has to re-derive it
 * from role-specific booleans. The governing invariant is:
 *
 *   A retry is safe whenever the retry window admits only handoff (and
 *   read-only) tools, regardless of which business tools the failed turn used.
 *
 * Business access stays closed except for a single, proven never-dispatched
 * file operation under the original reviewed assignment.
 */

export const HANDOFF_ACTIONS = Object.freeze({
  NONE: 'none',
  YIELD: 'yield',
  RETRY: 'retry',
  SETTLE: 'settle',
  PAUSE_ROOT: 'pause-root',
});

export const HANDOFF_OUTCOMES = Object.freeze({
  COORDINATOR: 'coordinator',
  COMPLETE: 'complete',
  CANCELLING: 'cancelling',
  PROVISION_FAILED: 'provision-failed',
  REPLAN: 'replan',
  YIELD: 'yield',
  RETRY: 'retry',
  HANDOFF_MISS: 'handoff-miss',
  HOST_ERROR: 'host-error',
});

const ROLE_TERMINAL_TOOL = Object.freeze({
  [ROLE.Supervisor]: 'submit_report',
  [ROLE.Reviewer]: 'submit_review',
  [ROLE.Agent]: 'submit_result',
  [ROLE.Provisioner]: 'fulfill_provision',
  [ROLE.Clerk]: 'submit_clerk_report',
});

/**
 * Tools admitted during a submission-only retry, per role. They are the exact
 * handoffs that can close the role's current assignment plus the read-only
 * context it needs to do so. Management tools that mutate call lifecycle,
 * drafts, peer channels or acceptance stay hidden: those are what a replay must
 * never repeat.
 */
const ROLE_RETRY_TOOLS = Object.freeze({
  [ROLE.Supervisor]: Object.freeze([
    'submit_plan', 'submit_report', 'submit_request', 'accept_output', 'accept_work',
    'inspect_assignment', 'inspect_call',
  ]),
  [ROLE.Reviewer]: Object.freeze(['submit_review', 'submit_request', 'inspect_assignment']),
  [ROLE.Agent]: Object.freeze(['submit_result', 'submit_request', 'inspect_assignment']),
  [ROLE.Provisioner]: Object.freeze(['fulfill_provision', 'submit_request', 'inspect_assignment']),
  [ROLE.Clerk]: Object.freeze(['submit_clerk_report', 'submit_request', 'inspect_assignment']),
});

// Read-only inspection is always safe to repeat and should stay available even
// if the failed turn already used it.
const RETRY_ALWAYS_READ_ONLY = new Set(['inspect_assignment', 'inspect_call']);

// A narrowly scoped correction is not a replay of the original assignment.
// Its capability lives only on the original seat, never in a saved delivery:
// a restart, another delivery or a request response cannot grant it again.
const corrections = new WeakMap();
export function armCorrection(member, delivery, { tool, args }) {
  corrections.set(member, { deliveryId: delivery.id, tool, args });
}

export function clearCorrection(member) { corrections.delete(member); }

/** Additional restriction only. All normal role, ledger and Host guards still apply. */
export function allowsCorrectionTool(member, name, exec) {
  if (ROLE_RETRY_TOOLS[ROLE.Agent].includes(name)) return true;
  const grant = corrections.get(member);
  if (!grant || member.role !== ROLE.Agent || grant.deliveryId !== member.deliveryId ||
      grant.tool !== member.assignment?.correctionTool || name !== grant.tool ||
      exec?.parent || typeof exec?.token !== 'symbol' || !equal(exec.arguments, grant.args)) return false;
  // The Host mints an opaque token per execution. A repeated check of the same
  // execution is idempotent; even concurrent calls sharing a model ID are not.
  grant.token ??= exec.token;
  return grant.token === exec.token;
}

export function terminalToolFor(role) {
  return ROLE_TERMINAL_TOOL[role] ?? 'submit_request';
}

/**
 * The tool that closes this role's assignment can never be removed from its own
 * retry window, no matter what else the failed turn attempted. Without this floor
 * the window can seal itself shut: a role whose only mistake was a malformed
 * handoff payload would find the one tool that fixes it confiscated by that very
 * attempt, and the only remaining move would be to escalate to the user.
 */
export function submissionToolsFor(role, executed = []) {
  const base = ROLE_RETRY_TOOLS[role] ?? [];
  const done = new Set(executed);
  const admitted = base.filter(name => RETRY_ALWAYS_READ_ONLY.has(name) || !done.has(name));
  const terminal = terminalToolFor(role);
  if (!admitted.includes(terminal) && base.includes(terminal)) admitted.push(terminal);
  return new Set(admitted);
}

export function isModelFormatError(error) {
  if (!error) return false;
  return error.code === 'MALFORMED_RESPONSE' || /invalid JSON/i.test(String(error.message ?? error));
}

export function retryModeFor({ role, reportReady = false }) {
  return role === ROLE.Supervisor && reportReady ? 'report-submission' : 'submission-only';
}

/**
 * One decision per ended turn. `turnError` is the Host/Agent error object when
 * the turn ended in error; `cleanStop` means the model stopped without a typed
 * handoff (including a prose-only reply).
 *
 * Outcome ordering matters:
 *  - submitted/cancelling/provision-failed/replanning are already settled;
 *  - an awaited continuation is the documented protocol, so the turn yields;
 *  - a real Host error is infrastructure, not a formatting slip: it keeps the
 *    existing fail-closed pause for call-executing roles and settles read-only
 *    roles (Reviewer verdict, Clerk query);
 *  - only a clean stop or a model JSON error is a handoff miss, and one
 *    submission-only retry is attempted before the role settles.
 */
export function classifyHandoff({ role, submitted, cancelling, handoffFailure, replanning, awaiting, delivery, retries = 0, turnError, cleanStop }) {
  if (role === ROLE.Coordinator) return { outcome: HANDOFF_OUTCOMES.COORDINATOR, action: HANDOFF_ACTIONS.NONE };
  if (submitted) return { outcome: HANDOFF_OUTCOMES.COMPLETE, action: HANDOFF_ACTIONS.NONE };
  if (cancelling) return { outcome: HANDOFF_OUTCOMES.CANCELLING, action: HANDOFF_ACTIONS.NONE };
  if (handoffFailure) return { outcome: HANDOFF_OUTCOMES.PROVISION_FAILED, action: HANDOFF_ACTIONS.NONE };
  if (replanning) return { outcome: HANDOFF_OUTCOMES.REPLAN, action: HANDOFF_ACTIONS.NONE };
  if (awaiting) return { outcome: HANDOFF_OUTCOMES.YIELD, action: HANDOFF_ACTIONS.YIELD, waitingFor: awaiting };
  if (!cleanStop && !isModelFormatError(turnError) && !(role === ROLE.Agent && turnError?.code === 'INVALID_TOOL_ARGUMENTS')) {
    const readOnlyRole = role === ROLE.Reviewer || role === ROLE.Clerk;
    return {
      outcome: HANDOFF_OUTCOMES.HOST_ERROR,
      action: readOnlyRole ? HANDOFF_ACTIONS.SETTLE : HANDOFF_ACTIONS.PAUSE_ROOT,
      failure: turnError?.message ? String(turnError.message).slice(0, 2000) : null,
    };
  }
  if (delivery && retries < 1) return { outcome: HANDOFF_OUTCOMES.RETRY, action: HANDOFF_ACTIONS.RETRY };
  return { outcome: HANDOFF_OUTCOMES.HANDOFF_MISS, action: HANDOFF_ACTIONS.SETTLE };
}

/**
 * Reminder attached to the one submission-only retry. It must state exactly
 * what is left, that business tools are gone, and how to keep the payload
 * small enough for the model to finish streaming it.
 */
export function handoffRetryReminder({ role, formatError = false, reportReady = false, diagnosis = null }) {
  // A Supervisor has two legal closing handoffs: plan the next step, or report
  // when the objective is complete.
  const terminal = role === ROLE.Supervisor ? 'submit_plan or submit_report' : terminalToolFor(role);
  const lead = formatError
    ? 'Your previous turn ended because the tool-call JSON was invalid, so no new tool was executed and no typed handoff landed.'
    : 'Your previous turn ended without the required typed handoff.';
  const state = reportReady
    ? 'All previously dispatched work is settled, so this call is report-ready: if the objective is complete, call submit_report now; if more work is still required, submit_plan the next reviewed step. Settled child-call results are attached to the report automatically; never replace them with an index to a key you did not emit.'
    : `Do not repeat finished work: call ${terminal} now with the value you already produced (or submit_request when you are genuinely blocked).`;
  return `Call ${reportReady ? 'submit_report' : terminal} now; a prose reply does not complete the assignment. ${lead}${formatDiagnosis(diagnosis)} The Host has disabled business tools for this delivery, so replaying it cannot repeat a completed action. ${state} ` +
    'Keep the tool-call JSON compact and valid: stay well under ~8 KB, reference settled work/child results by id (workTaskIds/childCallIds) instead of pasting them, ' +
    'close every brace and bracket, and escape every newline, quote and backslash inside strings.';
}

/** A specific, bounded repair hint is more useful than "invalid JSON" alone.
 * The failed payload is never echoed: only its last few characters and the
 * exact missing closers are listed, so the reminder itself stays small. */
function formatDiagnosis(diagnosis) {
  if (!diagnosis) return '';
  const parser = diagnosis.parserError ? ` Parser: ${String(diagnosis.parserError).slice(0, 400)}.` : '';
  const tool = diagnosis.tool ? ` Failed tool: ${diagnosis.tool}${diagnosis.bytes !== undefined ? ` (${diagnosis.bytes} bytes)` : ''}.` : '';
  if (diagnosis.ok === true) {
    return `${tool}${parser} The payload ends with ${diagnosis.depth} unclosed JSON structure(s); appending ${JSON.stringify(diagnosis.appended)} would make it parse. Last characters: ${JSON.stringify(diagnosis.tail ?? '')}.`;
  }
  if (diagnosis.reason) {
    return `${tool}${parser} The payload is not safely repairable by closing brackets alone (${diagnosis.reason}); rewrite it instead of guessing.${diagnosis.tail ? ` Last characters: ${JSON.stringify(diagnosis.tail)}.` : ''}`;
  }
  return `${tool}${parser}`;
}

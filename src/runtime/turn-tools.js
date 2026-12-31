import { sha256 } from '../store/canonical.js';

// Only applies to the existing serialized management-tool wrapper. Native and
// package tools never acquire a new hard gate from dashboard observations.
const MAX_IDENTICAL_FAILURES = 5;
const recovery = new Set(['inspect_recovery', 'recover_root', 'resume_call', 'pause_call', 'cancel_call',
  'resolve_request', 'retry_instantiation', 'reactivate_group', 'accept_work', 'accept_output', 'publish_preview']);

export function resetTurnTools(member) {
  member.turnToolCalls = 0;
  member.turnToolNames = [];
  member.turnFailure = null;
}

export function checkRepeatedAttempt(member, name, args) {
  const last = member.turnFailure;
  if (last?.name === name && last.count >= MAX_IDENTICAL_FAILURES && last.args === sha256(args)) {
    throw new Error(`TOOL_DISABLED: "${name}" failed ${last.count} times consecutively with the same arguments and error. ` +
      'Change the arguments or strategy, or report the blocker. Other arguments are still allowed.');
  }
}

export function recordToolFailure(member, name, args, error, { finish, handoff }) {
  const last = member.turnFailure;
  member.turnFailure = null;
  if (finish || handoff || recovery.has(name) || !error?.message) return;
  // Retain a single streak, not a per-tool blacklist or raw inputs/errors.
  // Canonical JSON ignores object key order, but preserves every value.
  try {
    const key = sha256(args);
    const reason = sha256([error.name ?? null, error.code ?? null, error.reason ?? null, error.message]);
    const same = last?.name === name && last.args === key && last.reason === reason;
    member.turnFailure = { name, args: key, reason, count: same ? last.count + 1 : 1 };
  } catch { /* Uncomparable failures must not mask the actual tool error. */ }
}

/**
 * Review protocol vocabulary and deterministic approval policy.
 *
 * The split is deliberate:
 * - `pre` clauses describe why a plan must not be dispatched.
 * - `post` clauses describe why a finished delivery must not be accepted.
 * - Policies may sign a task without a model Reviewer only when the runtime has
 *   already checked every mechanical condition; the signature is recorded as
 *   `policy-approval`, never as a Reviewer signature.
 */

import { defaultToolRegistry } from '../core/tool-registry.js';

export const REVIEW_STAGE = Object.freeze({ pre: 'pre', post: 'post' });

/** Operations whose review gates execution, not the returned result. */
export const PRE_CLAUSES = Object.freeze([
  'objective-drift',      // plan no longer serves the original call
  'constraint-violation', // plan breaks an explicit constraint
  'tool-overreach',       // requested tools exceed what the task needs
  'invalid-target',       // executor/position/binding cannot be satisfied
  'ignored-divergence',   // revised plan does not address a proven divergence
  'scope-drift',          // revision silently widens objective/acceptance/tools
]);

/** Operations whose review verifies a produced result. */
export const POST_CLAUSES = Object.freeze([
  'missing-acceptance',      // an acceptance criterion is unmet
  'contract-mismatch',       // outputs do not match the declared contract
  'evidence-contradiction',  // claim contradicts Host-attested execution facts
  'unverified-claim',        // material claim has no supporting evidence
  'unaddressed-adjustment',  // an accepted plan adjustment is absent from the result
]);

export const ALL_CLAUSES = Object.freeze([...PRE_CLAUSES, ...POST_CLAUSES]);
const ALL_CLAUSE_SET = new Set(ALL_CLAUSES);

export const OPERATION_STAGE = Object.freeze({
  work: REVIEW_STAGE.pre, hire: REVIEW_STAGE.pre, release: REVIEW_STAGE.pre,
  instantiate: REVIEW_STAGE.pre, call: REVIEW_STAGE.pre, report: REVIEW_STAGE.post,
});

export function stageOf(operation) {
  return OPERATION_STAGE[operation] ?? REVIEW_STAGE.pre;
}

export function clausesFor(operation) {
  return stageOf(operation) === REVIEW_STAGE.post ? POST_CLAUSES : PRE_CLAUSES;
}

/**
 * Clause membership is validated here; stage-specific membership is validated
 * by the runtime because only it knows the operation being reviewed. A blocking
 * issue without a clause stays legal for backwards compatibility, but a clause
 * that names the wrong stage is always rejected.
 */
export function validateClauseShape(issues) {
  if (issues === undefined) return;
  if (!Array.isArray(issues)) throw new TypeError('blockingIssues must be an array');
  for (const issue of issues) {
    if (issue === null || typeof issue !== 'object' || Array.isArray(issue)) throw new TypeError('blocking issue must be an object');
    if (issue.clause === undefined) continue;
    if (typeof issue.clause !== 'string' || !ALL_CLAUSE_SET.has(issue.clause)) throw new TypeError(`unknown review clause ${JSON.stringify(issue.clause)}`);
  }
}

export function validateStageClauses(operation, issues = []) {
  const allowed = clausesFor(operation);
  for (const issue of issues) {
    if (!issue?.clause) continue;
    if (!allowed.includes(issue.clause)) {
      throw new TypeError(`clause ${issue.clause} is not valid for a ${stageOf(operation)} review of ${operation}`);
    }
  }
}

/**
 * Deterministic policies. `bounds` carries facts the runtime already verified
 * (for example an exact composition match), so the policy never re-derives
 * authority from model text.
 */
export const REVIEW_POLICIES = Object.freeze([
  Object.freeze({
    id: 'declared-hire', version: 1,
    applies: ({ operation, limits }) => operation === 'hire' && limits.reviewPolicy !== 'strict',
  }),
  Object.freeze({
    id: 'idle-release', version: 1,
    applies: ({ operation, limits }) => operation === 'release' && limits.reviewPolicy !== 'strict',
  }),
  Object.freeze({
    id: 'exact-use-instantiate', version: 1,
    applies: ({ operation, limits, bounds }) => operation === 'instantiate'
      && limits.reviewPolicy === 'aggressive' && bounds?.exactComposition === true,
  }),
  Object.freeze({
    id: 'read-only-work', version: 1,
    applies: ({ operation, limits, bounds }) => operation === 'work'
      && limits.reviewPolicy === 'aggressive' && bounds?.readOnlyTools === true,
  }),
]);

/** The first matching policy, or null when a model Reviewer must decide. */
export function policyApprovalFor(context) {
  if (stageOf(context.operation) === 'pre') {
    if (context.limits.reviewMode === 'off') return { id: 'review-disabled', version: 1 };
    if (context.limits.reviewMode === 'verify-only') return { id: 'verify-only-mode', version: 1 };
  }
  return REVIEW_POLICIES.find(policy => policy.applies(context)) ?? null;
}

export const READ_ONLY_NATIVE_TOOLS = Object.freeze(defaultToolRegistry.names.filter(name => defaultToolRegistry.isReadOnly(name)));

export function isReadOnlyToolSet(tools = [], registry = defaultToolRegistry) {
  return tools.length > 0 && tools.every(name => registry.isReadOnly(name));
}

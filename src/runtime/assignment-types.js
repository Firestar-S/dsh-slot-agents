import { ROLE } from '../core/roles.js';

const statuses = (...values) => Object.freeze(values);

/**
 * Assignment operations are a registry, not an ever-growing switch. Each entry
 * declares the executor role, the plan handler that creates the assignment, the
 * input fields the generic plan entry requires, and the statuses the assignment
 * may persist. Unknown operations and unknown persisted statuses fail closed.
 *
 * Review stays uniform (every assignment is sent to the bound Reviewer) and
 * execution lives in the provisioning service, so neither is duplicated here.
 */
export const ASSIGNMENT_OPERATIONS = Object.freeze({
  work: Object.freeze({
    targetRole: ROLE.Agent,
    plan: 'planWork',
    requiredInput: Object.freeze(['steps']),
    statuses: statuses('planned', 'working', 'awaiting-work', 'awaiting-decision', 'accepted', 'rejected', 'reported', 'superseded'),
  }),
  hire: Object.freeze({
    targetRole: ROLE.Provisioner,
    plan: 'planHire',
    requiredInput: Object.freeze(['position']),
    statuses: statuses('planned', 'completed', 'rejected'),
  }),
  release: Object.freeze({
    targetRole: ROLE.Provisioner,
    plan: 'planRelease',
    // planRelease owns this payload check because it also accepts the nested
    // subject.agentId alias; the registry does not duplicate that alias rule.
    requiredInput: Object.freeze([]),
    statuses: statuses('planned', 'completed', 'rejected'),
  }),
});

/** Resolve one operation or fail with the exact unsupported name. */
export function assignmentOperation(name) {
  if (typeof name !== 'string' || !Object.hasOwn(ASSIGNMENT_OPERATIONS, name)) {
    throw new Error(`Unknown assignment operation ${JSON.stringify(name)}; expected one of ${Object.keys(ASSIGNMENT_OPERATIONS).join(', ')}`);
  }
  return ASSIGNMENT_OPERATIONS[name];
}

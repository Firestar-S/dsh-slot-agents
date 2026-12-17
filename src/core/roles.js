/**
 * Formal role names. The old A/B/C/D/E letters were shorthand and are no
 * longer written to flows, actors or prompts.
 */
export const ROLE = Object.freeze({
  Coordinator: 'Coordinator',
  Supervisor: 'Supervisor',
  Reviewer: 'Reviewer',
  Agent: 'Agent',
  Provisioner: 'Provisioner',
  Clerk: 'Clerk',
});

/** Roles that participate in the signed A-E task hierarchy, in protocol order. */
export const LEDGER_ROLES = [ROLE.Coordinator, ROLE.Supervisor, ROLE.Reviewer, ROLE.Agent, ROLE.Provisioner];

/** Read-only support roles; they never sign, dispatch or execute tasks. */
export const CLERK_ROLES = [ROLE.Clerk];

export const ALL_ROLES = Object.freeze([...LEDGER_ROLES, ...CLERK_ROLES]);

/** Eligibility only; execution still validates the surrounding governance seats. */
export function isEntryRole(role) {
  return role === ROLE.Supervisor || role === ROLE.Coordinator || role === ROLE.Agent;
}

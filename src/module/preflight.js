import { ROLE } from '../core/roles.js';
import { createExecutionPlan } from './execution-plan.js';
import { createCompositionPlan } from './wiring.js';

/** Validate a compiled tree without provisioning seats or invoking any tools. */
export function preflightModule(compiled, toolRegistry, visit) {
  function check(module, prefix) {
    let execution, composition;
    try {
      execution = createExecutionPlan(module, toolRegistry);
      if (prefix && execution.roles[ROLE.Coordinator]) throw new Error('Child module cannot declare a Coordinator position');
      if (prefix && module.parallelRead) throw new Error('parallelRead requires a root-owned instance');
      composition = createCompositionPlan(module);
      // Capacity is per group, never a sum across child modules.
      const agents = Object.values(execution.positions).filter(position => position.role === ROLE.Agent).length;
      for (const limit of ['maxSubordinates', 'maxAgents']) {
        const capacity = execution.runtime[limit];
        if (agents > capacity) throw new Error(`Module declares ${agents} Agent positions, exceeding limits.${limit} ${capacity}`);
      }
    } catch (error) {
      if (!prefix) throw error;
      throw new Error(`${prefix.slice(0, -1)}: ${error.message}`, { cause: error });
    } finally {
      // Draft previews also need references and successful stages on failure.
      visit?.(module, prefix, execution, composition);
    }
    for (const [alias, child] of Object.entries(module.compiled.modules)) check(child, `${prefix}uses.${alias}.`);
    return execution;
  }
  return check(compiled, '');
}

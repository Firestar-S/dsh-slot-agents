import { clone } from '../store/canonical.js';
import { isEntryRole, ROLE } from '../core/roles.js';
import { isReadOnlyPosition, moduleLimits, normalizeModuleSpec } from './spec.js';
import { normalizeBindings } from './ports.js';
import { defaultToolRegistry } from '../core/tool-registry.js';


const singletonRoles = new Set([ROLE.Coordinator, ROLE.Supervisor, ROLE.Reviewer, ROLE.Provisioner, ROLE.Clerk]);

/**
 * Derive runtime policy directly from native positions. There is no authored
 * legacy flow, task/plan placeholder slot, roster, provision edge or roleTemplates.
 * Role relations are generated policy projections, not another definition source.
 */
export function createExecutionPlan(input, toolRegistry = defaultToolRegistry) {
  const { compiled: _compiled, ...definition } = input;
  const module = normalizeModuleSpec(definition);
  for (const name of Object.keys(module.tools)) if (toolRegistry.has(name)) throw new Error(`Package tool conflicts with Host tool: ${name}`);
  const roles = {}, positions = {};
  for (const [name, spec] of Object.entries(module.positions)) {
    if (singletonRoles.has(spec.role) && roles[spec.role]) throw new Error(`Multiple ${spec.role} positions require an explicit governance policy`);
    roles[spec.role] ??= name;
    const allowed = spec.tools.allow.filter(tool => !spec.tools.deny.includes(tool));
    if (spec.role !== ROLE.Agent && allowed.length) throw new Error(`${spec.role} cannot inherit native execution tools`);
    for (const tool of allowed) if (!toolRegistry.has(tool) && !Object.hasOwn(module.tools, tool)) throw new Error(`Unknown tool implementation ${tool} at ${name}`);
    positions[name] = { ...clone(spec), id: name, prompt: spec.context };
    if (isReadOnlyPosition(spec)) positions[name].tools.allow = allowed.filter(tool => toolRegistry.isReadOnly(tool));
  }
  const entryRole = positions[module.entry].role;
  if (!roles[ROLE.Agent] && !(module.parallelRead && entryRole === ROLE.Supervisor && !roles[ROLE.Coordinator])) throw new Error('A module requires at least one Agent position');
  if (!isEntryRole(entryRole)) throw new Error('Invalid module execution entry');
  // A supervised team needs its governance ring; a leaf module is a single
  // Agent entry and carries no planning, review or provisioning seats.
  if (entryRole !== ROLE.Agent && (!roles[ROLE.Supervisor] || !roles[ROLE.Reviewer] || !roles[ROLE.Provisioner])) throw new Error('A supervised module entry requires Supervisor, Reviewer and Provisioner positions');
  if (entryRole === ROLE.Agent && roles[ROLE.Supervisor]) throw new Error('An Agent entry module cannot also declare a Supervisor position');
  return { module, roles, positions, runtime: moduleLimits(module) };
}

/** Explicit consumption controls projection. No input is injected into every role. */
export async function projectPositionInputs(module, positionName, bindings, { resolve, partial = false } = {}) {
  const { compiled: _compiled, ...definition } = module;
  const spec = normalizeModuleSpec(definition);
  const position = spec.positions[positionName];
  if (!position) throw new Error('Unknown module position');
  // Instance-scoped capability projection passes only instance bindings and needs
  // partial resolution: call-bound ports are data, never capability inputs.
  const values = normalizeBindings(spec.interface.inputs, bindings, { partial });
  // Reviewer sees the task/plan and declared execution capability evidence, not
  // arbitrary externally authored skill instructions. Its isolation is preserved.
  if (position.role === ROLE.Reviewer) return { inputs: {}, context: [], skills: [], handles: {} };
  // A position may refine only explicitly consumed, same-name module inputs.
  // Declaring a position input never grants access to an unconsumed value.
  // Local authored defaults are independent configuration, not external binding.
  const selected = Object.fromEntries(position.consumes.filter(name => Object.hasOwn(values, name)).map(name => [name, values[name]]));
  const declared = Object.fromEntries(Object.entries(selected).filter(([name]) => Object.hasOwn(position.inputs, name)));
  // Capability preparation may omit call-bound position inputs; the call-time
  // projection (partial=false) still enforces them.
  const projected = { ...selected, ...normalizeBindings(position.inputs, declared, { partial }) };
  const result = { inputs: {}, context: [], skills: [], handles: {} };
  for (const [name, value] of Object.entries(projected)) {
    const port = position.inputs[name] ?? spec.interface.inputs[name];
    result.inputs[name] = clone(value);
    if (value.kind === 'inline') {
      result.context.push({ name, value: clone(value.value), source: { port: name, transport: 'inline' } });
    } else if (value.kind === 'handle') {
      result.handles[name] = { handle: value.handle, type: port.type };
    } else {
      if (typeof resolve !== 'function') throw new Error(`Reference resolver required for ${name}`);
      const entry = await resolve(port.type, value.ref);
      if (entry.id !== value.ref.id || entry.revision !== value.ref.revision || entry.hash !== value.ref.hash) throw new Error(`Input ${name} identity mismatch`);
      if (port.type === 'skill') result.skills.push({ name, entry });
      else result.context.push({ name, value: entry.body.text ?? entry.body, source: { port: name, transport: 'reference', ref: clone(value.ref) } });
    }
  }
  return result;
}

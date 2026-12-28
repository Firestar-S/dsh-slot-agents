import { clone } from '../store/canonical.js';
import { isEntryRole } from '../core/roles.js';
import { normalizeModuleSpec, normalizeExactRef, moduleLimits } from './spec.js';
import { normalizeBindings, normalizeBinding, matchPortTypes } from './ports.js';

export { parseModuleSpec, normalizeModuleSpec } from './spec.js';
const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const refKey = (kind, ref) => `${kind}:${ref.id}@${ref.revision}:${ref.hash}`;

/**
 * Resolve only exact pins supplied by the definition. Resolvers are trusted host
 * functions; returned definitions are still treated as untrusted data. A package
 * store owns package-byte verification; a body-only resolver must provide that
 * guarantee itself. This compiler never loads paths, evaluates code, or creates
 * runtime instances, and its result is not an authority grant.
 *
 * Returns normalized ModuleSpec plus {compiled:{references,typeChecks,modules}}.
 * `modules` maps uses aliases to recursively compiled child definitions; source
 * uses retain exact refs and normalized bindings. Position overrides replace
 * complete fields of the resolved position, not recursively merge policy.
 */
function definitionResolver(options) {
  const inheritanceDepth = 8;
  const cache = new Map();

  async function resolve(ref) {
    const resolver = options.resolveModule;
    assert(typeof resolver === 'function', `resolveModule is required for ${ref.id}`);
    const key = refKey('module', ref);
    if (!cache.has(key)) cache.set(key, (async () => {
      const record = clone(await resolver(clone(ref), { kind: 'module' }));
      assert(object(record), `resolver returned no module for ${ref.id}`);
      const envelope = own(record, 'body');
      if (envelope) {
        for (const field of ['id', 'revision', 'hash']) if (own(record, field)) assert(record[field] === ref[field], `module resolver ${field} does not match exact reference ${ref.id}`);
      }
      const body = envelope ? record.body : record;
      const result = normalizeModuleSpec(body);
      assert(result.id === ref.id, `module definition id does not match exact reference ${ref.id}`);
      return result;
    })());
    return clone(await cache.get(key));
  }

  async function expand(authored, ancestors = new Set(), depth = 0, path = 'extends') {
    const child = normalizeModuleSpec(authored);
    if (!child.extends) return { spec: child, references: [] };
    assert(depth < inheritanceDepth, `module extends exceeds maximum depth ${inheritanceDepth} at ${child.id}`);
    const ref = child.extends, key = refKey('module', ref);
    assert(!ancestors.has(key), `cyclic module extends at ${child.id} -> ${ref.id}`);
    const next = new Set(ancestors); next.add(key);
    let base;
    try { base = await resolve(ref); }
    catch (error) { throw new TypeError(`module extends ${ref.id}@${ref.revision}: ${error.message}`); }
    const expanded = await expand(base, next, depth + 1, `${path}.extends`);
    const { extends: _extends, ...overrides } = child;
    const merged = { ...expanded.spec, ...overrides, id: child.id, format: child.format, version: child.version };
    for (const field of ['positions', 'uses', 'tools', 'limits']) merged[field] = { ...(expanded.spec[field] ?? {}), ...(child[field] ?? {}) };
    merged.interface = {};
    for (const side of ['inputs', 'outputs']) merged.interface[side] = { ...expanded.spec.interface[side], ...(child.interface?.[side] ?? {}) };
    merged.wiring = [...expanded.spec.wiring, ...(child.wiring ?? [])];
    return { spec: normalizeModuleSpec(merged), references: [{ kind: 'module', ref: clone(ref), path }, ...expanded.references] };
  }

  return { resolve, expand };
}

export async function compileModule(input, options = {}) {
  const root = normalizeModuleSpec(typeof input === 'string' ? JSON.parse(input) : input);
  const maxDepth = options.maxDepth ?? 64;
  assert(Number.isSafeInteger(maxDepth) && maxDepth > 0 && maxDepth <= 256, 'maxDepth must be an integer from 1 to 256');
  const { resolve, expand } = definitionResolver(options);
  async function compile(authored, ancestors, depth) {
    assert(depth <= maxDepth, 'module composition exceeds maxDepth');
    const expanded = await expand(authored);
    const spec = expanded.spec;
    const references = [], seenRefs = new Set();
    const audit = (kind, ref, path) => {
      const exact = normalizeExactRef(ref);
      const key = `${refKey(kind, exact)}:${path}`;
      if (!seenRefs.has(key)) { references.push({ kind, ref: exact, path }); seenRefs.add(key); }
    };
    for (const reference of expanded.references) audit(reference.kind, reference.ref, reference.path);
    for (const [name, tool] of Object.entries(spec.tools)) {
      if (tool.source !== 'library') continue;
      const { ref } = tool;
      assert(typeof options.resolveTool === 'function', `resolveTool is required for ${ref.id}`);
      const entry = await options.resolveTool(clone(ref));
      assert(entry?.id === ref.id && entry.revision === ref.revision && entry.hash === ref.hash &&
        entry.body?.format === 'slot-agents/tool' && entry.body.id === ref.id && entry.body.version === 1,
      `Tool resolver does not match exact reference ${ref.id}`);
      audit('tool', ref, `tools.${name}.ref`);
    }
    const auditPorts = (ports, path) => {
      for (const [name, port] of Object.entries(ports)) if (own(port, 'default')) {
        const binding = normalizeBinding(port, port.default);
        if (binding.kind === 'reference') audit(port.type, binding.ref, `${path}.${name}.default`);
      }
    };
    auditPorts(spec.interface.inputs, 'interface.inputs');
    auditPorts(spec.interface.outputs, 'interface.outputs');
    // Capability is fixed at instantiation: a skill port materializes tools and
    // context, so it must be instance-bound. Call-bound ports stay pure data.
    for (const [name, port] of Object.entries(spec.interface.inputs)) assert(port.type !== 'skill' || port.binding === 'instance', `interface.inputs.${name}: skill ports must be instance-bound`);
    for (const [name, position] of Object.entries(spec.positions)) {
      const resolved = spec.positions[name];
      for (const kind of ['skills', 'documents']) for (const [index, ref] of resolved[kind].entries()) audit(kind === 'skills' ? 'skill' : 'document', ref, `positions.${name}.${kind}[${index}]`);
      auditPorts(resolved.inputs, `positions.${name}.inputs`);
      auditPorts(resolved.outputs, `positions.${name}.outputs`);
      for (const [portName, port] of Object.entries(resolved.inputs)) assert(port.type !== 'skill' || port.binding === 'instance', `positions.${name}.inputs.${portName}: skill ports must be instance-bound`);
    }
    assert(isEntryRole(spec.positions[spec.entry].role), 'resolved entry must be Supervisor, Coordinator or Agent');
    const modules = {}, authoredBindings = {};
    for (const [alias, use] of Object.entries(spec.uses)) {
      authoredBindings[alias] = new Set(Object.keys(use.bindings));
      audit('module', use.module, `uses.${alias}.module`);
      const key = refKey('module', use.module);
      assert(!ancestors.has(key), `cyclic module use at ${alias} (${use.module.id})`);
      const next = new Set(ancestors); next.add(key);
      modules[alias] = await compile(await resolve(use.module), next, depth + 1);
      use.bindings = normalizeBindings(modules[alias].interface.inputs, use.bindings, { partial: true });
      for (const [name, binding] of Object.entries(use.bindings)) if (binding.kind === 'reference') audit(modules[alias].interface.inputs[name].type, binding.ref, `uses.${alias}.bindings.${name}`);
    }
    const checks = [], wired = new Set();
    for (const [index, edge] of spec.wiring.entries()) {
      const sourcePorts = edge.from.instance === '$' ? spec.interface.inputs : modules[edge.from.instance].interface.outputs;
      const targetPorts = edge.to.instance === '$' ? spec.interface.outputs : modules[edge.to.instance].interface.inputs;
      assert(own(sourcePorts, edge.from.port), `wiring[${index}]: unknown source port ${edge.from.instance}.${edge.from.port}`);
      assert(own(targetPorts, edge.to.port), `wiring[${index}]: unknown target port ${edge.to.instance}.${edge.to.port}`);
      const source = sourcePorts[edge.from.port], target = targetPorts[edge.to.port];
      if (edge.to.instance !== '$') {
        assert(!authoredBindings[edge.to.instance].has(edge.to.port), `wiring[${index}]: target also has a static binding`);
        // Defaults are fallbacks, not a competing authored producer.
        delete spec.uses[edge.to.instance].bindings[edge.to.port];
        if (target.binding === 'instance') {
          assert(edge.from.instance === '$' && source.binding === 'instance', `wiring[${index}]: instance input requires a parent instance-bound source`);
        }
      }
      const check = matchPortTypes(source, target);
      assert(check.status !== 'incompatible', `wiring[${index}]: incompatible ports: ${check.reasons.join('; ')}`);
      checks.push({ index, ...check });
      wired.add(`${edge.to.instance}/${edge.to.port}`);
    }
    for (const [alias, child] of Object.entries(modules)) for (const [name, port] of Object.entries(child.interface.inputs)) {
      assert(!port.required || own(spec.uses[alias].bindings, name) || wired.has(`${alias}/${name}`), `uses.${alias}: missing required child input ${name}`);
    }
    if (spec.parallelRead) validateReaders(spec, modules, checks);
    return { ...spec, compiled: { references, typeChecks: checks, modules } };
  }
  return compile(root, new Set(), 0);
}

// Opt-in v1 recipe: the only data flowing into either fresh session is the
// exact same inline text. The parent synthesizes, not copies, the final answer.
function validateReaders(spec, modules, checks) {
  const limits = moduleLimits(spec);
  assert(spec.positions[spec.entry].role === 'Supervisor' && limits.delegateSupervisor &&
    limits.maxActiveChildCalls >= 2 && limits.maxAgentDepth >= 2 && limits.reviewMode === 'gated' && limits.reviewPolicy !== 'aggressive' &&
    Object.keys(spec.positions).length === 3 && ['Supervisor', 'Reviewer', 'Provisioner'].every(role => Object.values(spec.positions).some(p => p.role === role)),
  'parallelRead requires a gated Supervisor with delegation, depth and child capacity >= 2');
  assert(Object.keys(modules).length === 2 && spec.wiring.length === 2 && checks.every(c => c.status === 'compatible'),
    'parallelRead requires two independent, compatible material wires');
  for (const [alias, m] of [['$', spec], ...Object.entries(modules)]) {
    const input = m.interface.inputs.material;
    assert(Object.keys(m.interface.inputs).length === 1 && input?.type === 'string' && input.required &&
      input.binding === 'call' && !own(input, 'default') && m.positions[m.entry].consumes.includes('material'),
    `parallelRead ${alias}: require one consumed, explicit string input material`);
    assert(Object.values(m.interface.outputs).some(p => p.required && !own(p, 'default')),
      `parallelRead ${alias}: require a non-default output`);
    assert(!Object.keys(m.tools).length && Object.values(m.positions).every(p => !p.skills.length && !p.documents.length && !p.tools.allow.length),
      `parallelRead ${alias}: only text-only positions without tools or fixed resources are allowed`);
    if (alias === '$') continue;
    const seat = m.positions[m.entry];
    assert(moduleLimits(m).maxAgents >= 2 && moduleLimits(m).maxSubordinates >= 2, `parallelRead ${alias}: reserve capacity for a fresh reader`);
    assert(seat.role === 'Agent' && Object.keys(m.positions).length === 1 && !Object.keys(m.uses).length && !m.wiring.length &&
      !Object.keys(spec.uses[alias].bindings).length && spec.wiring.some(edge => edge.from.instance === '$' && edge.to.instance === alias),
    `parallelRead ${alias}: expected a single wired Agent leaf`);
  }
}

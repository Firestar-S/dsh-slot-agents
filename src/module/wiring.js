import { clone, canonical } from '../store/canonical.js';
import { normalizeModuleSpec } from './spec.js';
import { normalizeBinding, normalizeBindings, normalizeExactRef, matchPortTypes } from './ports.js';

const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const sameRef = (a, b) => canonical(normalizeExactRef(a)) === canonical(normalizeExactRef(b));

/**
 * Pure dependency projection for the existing serial runtime, not a scheduler.
 * No instances, calls, authority or tool execution are created here. Only direct
 * child aliases participate in the DAG; `$` is the parent's input/output boundary.
 * Child definitions must have been resolved by compileModule first. Unknown
 * static type implication is retained as evidence; concrete bindings are checked
 * again by resolveReadyInputs. Data dependency cycles always reject.
 */
export function createCompositionPlan(input) {
  const compiled = clone(input);
  assert(object(compiled) && object(compiled.compiled) && object(compiled.compiled.modules), 'A compiled native module with resolved child modules is required');
  const { compiled: metadata, ...raw } = compiled;
  const module = normalizeModuleSpec(raw), nodes = Object.keys(module.uses), children = {}, dependencies = {}, outgoing = {}, checks = [];
  for (const alias of nodes) {
    assert(own(metadata.modules, alias), `Missing compiled child ${alias}`);
    const { compiled: _childMetadata, ...child } = metadata.modules[alias];
    children[alias] = normalizeModuleSpec(child);
    assert(children[alias].id === module.uses[alias].module.id, `Compiled child ${alias} identity mismatch`);
    dependencies[alias] = []; outgoing[alias] = [];
  }
  for (const alias of Object.keys(metadata.modules)) assert(own(module.uses, alias), `Unexpected compiled child ${alias}`);
  for (const [index, edge] of module.wiring.entries()) {
    const from = edge.from.instance === '$' ? module.interface.inputs : children[edge.from.instance].interface.outputs;
    const to = edge.to.instance === '$' ? module.interface.outputs : children[edge.to.instance].interface.inputs;
    assert(own(from, edge.from.port), `wiring[${index}]: missing source port`);
    assert(own(to, edge.to.port), `wiring[${index}]: missing target port`);
    const check = matchPortTypes(from[edge.from.port], to[edge.to.port]);
    assert(check.status !== 'incompatible', `wiring[${index}]: incompatible contracts`);
    checks.push({ index, ...check });
    if (edge.to.instance !== '$') {
      assert(!own(module.uses[edge.to.instance].bindings, edge.to.port), `wiring[${index}]: target also has a static binding`);
      if (to[edge.to.port].binding === 'instance') assert(edge.from.instance === '$' && from[edge.from.port].binding === 'instance', `wiring[${index}]: instance inputs require parent instance binding`);
    }
    if (edge.from.instance !== '$' && edge.to.instance !== '$') {
      const producer = edge.from.instance, consumer = edge.to.instance;
      assert(producer !== consumer, `Composition data dependency cycle at ${producer}`);
      if (!dependencies[consumer].includes(producer)) { dependencies[consumer].push(producer); outgoing[producer].push(consumer); }
    }
  }
  // Stable Kahn ordering preserves authored order among ready aliases.
  const order = [], remaining = new Map(nodes.map(alias => [alias, dependencies[alias].length]));
  while (order.length < nodes.length) {
    const alias = nodes.find(name => remaining.get(name) === 0 && !order.includes(name));
    assert(alias !== undefined, 'Composition data dependency cycle');
    order.push(alias);
    for (const consumer of outgoing[alias]) remaining.set(consumer, remaining.get(consumer) - 1);
  }
  return { format: 'slot-agents/composition-plan', version: 1, module, children, nodes, order, dependencies, edges: clone(module.wiring), typeChecks: checks };
}

/**
 * Read readiness from explicitly selected immutable calls, never a mutable
 * instance.lastOutput or a scan for the latest call. completedCalls is alias ->
 * exact Call {id,instanceId,moduleRef,status,acceptance,result:{status,outputs}}.
 * Optional instanceIds/selectedCallIds maps pin that selection to host-owned
 * identities. Every selected call must match the alias's exact module package.
 *
 * alias `$` assembles the parent's output ports instead of a child input set.
 * `inputs` is a flat normalized binding map; `bindings` splits instance/call
 * phases for the caller. Missing upstream/required values return ready:false;
 * malformed supplied values throw rather than coercing or hiding contract errors.
 */
export function resolveReadyInputs(planInput, alias, { parentInputs = {}, completedCalls = {}, instanceIds = {}, selectedCallIds = {} } = {}) {
  const plan = clone(planInput);
  assert(plan?.format === 'slot-agents/composition-plan' && plan.version === 1, 'A composition plan is required');
  assert(alias === '$' || own(plan.children, alias), `Unknown composition alias ${alias}`);
  for (const [label, values] of Object.entries({ completedCalls, instanceIds, selectedCallIds })) assert(object(values), `${label} must be a map`);
  const ports = alias === '$' ? plan.module.interface.outputs : plan.children[alias].interface.inputs;
  const values = normalizeBindings(ports, alias === '$' ? {} : plan.module.uses[alias].bindings, { partial: true });
  const parent = normalizeBindings(plan.module.interface.inputs, parentInputs, { partial: true });
  const missing = [], selectedCalls = {};
  const miss = (edge, reason) => missing.push({ instance: edge.from.instance, port: edge.from.port, targetPort: edge.to.port, reason });
  for (const edge of plan.edges.filter(item => item.to.instance === alias)) {
    let value;
    if (edge.from.instance === '$') {
      if (!own(parent, edge.from.port)) { miss(edge, 'parent input is missing'); delete values[edge.to.port]; continue; }
      value = parent[edge.from.port];
    } else {
      const producer = edge.from.instance;
      const call = own(completedCalls, producer) ? clone(completedCalls[producer]) : null;
      if (!object(call) || typeof call.id !== 'string' || !call.id || typeof call.instanceId !== 'string' || !call.instanceId) { miss(edge, 'an exact upstream call must be selected'); delete values[edge.to.port]; continue; }
      if ((own(instanceIds, producer) && call.instanceId !== instanceIds[producer]) || (own(selectedCallIds, producer) && call.id !== selectedCallIds[producer])) { miss(edge, 'upstream call selection identity mismatch'); delete values[edge.to.port]; continue; }
      let refMatches = false;
      try { refMatches = sameRef(call.moduleRef, plan.module.uses[producer].module); } catch { /* invalid pins are not usable */ }
      if (!refMatches) { miss(edge, 'upstream call module reference mismatch'); delete values[edge.to.port]; continue; }
      if (call.status !== 'succeeded' || call.acceptance !== 'accepted' || call.result?.status !== 'succeeded') { miss(edge, 'upstream call output is not succeeded and accepted'); delete values[edge.to.port]; continue; }
      if (!object(call.result.outputs) || !own(call.result.outputs, edge.from.port)) { miss(edge, 'selected upstream call has no output port'); delete values[edge.to.port]; continue; }
      // Recheck producer output as well as consumer input; never trust an envelope.
      const checkedOutputs = normalizeBindings(plan.children[producer].interface.outputs, call.result.outputs);
      value = checkedOutputs[edge.from.port];
      selectedCalls[producer] = { callId: call.id, instanceId: call.instanceId, moduleRef: normalizeExactRef(call.moduleRef) };
    }
    values[edge.to.port] = normalizeBinding(ports[edge.to.port], value, `${alias}.${edge.to.port}`);
  }
  for (const [name, port] of Object.entries(ports)) if (port.required && !own(values, name) && !missing.some(item => item.targetPort === name)) missing.push({ instance: alias, port: name, targetPort: name, reason: 'required input is missing' });
  const bindings = { instance: {}, call: {} };
  for (const [name, value] of Object.entries(values)) bindings[ports[name].binding][name] = value;
  return { ready: missing.length === 0, inputs: values, bindings, missing, reasons: missing.map(item => item.reason), selectedCalls };
}

/** Assemble only the exact accepted child outputs wired to the parent boundary. */
export function resolveCompositionOutputs(plan, options = {}) {
  const { inputs, ...result } = resolveReadyInputs(plan, '$', options);
  return { ...result, outputs: inputs };
}

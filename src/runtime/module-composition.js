import { clone, canonical } from '../store/canonical.js';
import { createCompositionPlan, resolveReadyInputs, resolveCompositionOutputs } from '../module/wiring.js';
import { normalizeBindings, normalizeExactRef } from '../module/ports.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';

const own = (value, key) => Object.hasOwn(value, key);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const sameRef = (a, b) => canonical(normalizeExactRef(a)) === canonical(normalizeExactRef(b));


/**
 * Persistable composition suggestions consumed by the normal ModuleRuntime tool
 * loop. This helper does not provision, call, approve, accept, enqueue or execute
 * anything. Every action still travels through the runtime's reviewed operations.
 * Instance selections persist by owner/alias; selected calls belong exclusively
 * to this parent call and are never inferred from latest output or history.
 */
export class ModuleComposition {
  context(root, parentCallId) {
    const call = root.registry.callRecord(parentCallId), instance = root.registry.instance(call.instanceId);
    assert(call.status === 'running' && instance.activeCallIds.includes(call.id) && instance.status === 'busy', 'Composition parent call is not active and running');
    const state = call.composition;
    assert(state && state.version === 1 && state.parentCallId === call.id && state.parentInstanceId === instance.id, 'Composition is not initialized for this parent call');
    return { call, instance, state };
  }

  async initialize(root, member, parentCallId) {
    const call = root.registry.callRecord(parentCallId), instance = root.registry.instance(call.instanceId);
    assert(member?.role === 'Supervisor' && member.id && member.instanceId === instance.id && member.assignment?.callId === call.id, 'Only the assigned parent Supervisor can initialize composition');
    assert(call.status === 'running' && instance.activeCallIds.includes(call.id) && instance.status === 'busy', 'Composition parent call is not active and running');
    if (call.composition) {
      const { state } = this.context(root, parentCallId);
      assert(state.ownerId === member.id, 'Composition owner is immutable');
      return clone(state);
    }
    assert(typeof root.library?.compile === 'function', 'Composition requires native definition compilation');
    const entry = await root.library.compile(instance.module);
    const plan = createCompositionPlan(entry.compiled);
    call.composition = { version: 1, parentCallId: call.id, parentInstanceId: instance.id, ownerId: member.id, plan, instances: {}, calls: {} };
    return clone(call.composition);
  }

  inputs(root, parentCallId, alias) {
    const { call, state } = this.context(root, parentCallId);
    const completedCalls = {};
    for (const [selectedAlias, callId] of Object.entries(state.calls)) completedCalls[selectedAlias] = root.registry.callRecord(callId);
    return resolveReadyInputs(state.plan, alias, { parentInputs: call.inputs, completedCalls, instanceIds: state.instances, selectedCallIds: state.calls });
  }

  registerInstance(root, parentCallId, alias, instanceId) {
    const { instance: parent, state } = this.context(root, parentCallId);
    assert(own(state.plan.module.uses, alias), `Unknown composition alias ${alias}`);
    if (own(state.instances, alias)) {
      assert(state.instances[alias] === instanceId, `Composition instance selection for ${alias} is immutable`);
    }
    const child = root.registry.instance(instanceId, state.ownerId);
    assert(child.ownerGroupId === parent.id && child.alias === alias && child.status !== 'retired', 'Composition child ownership, alias or group mismatch');
    assert(sameRef(child.moduleRef, state.plan.module.uses[alias].module), 'Composition child module reference mismatch');
    const resolved = this.inputs(root, parentCallId, alias);
    const expected = normalizeBindings(state.plan.children[alias].interface.inputs, resolved.bindings.instance, { binding: 'instance' });
    assert(canonical(expected) === canonical(child.bindings), 'Composition child instance bindings differ from this parent call');
    state.instances[alias] = child.id;
    return { alias, instanceId: child.id };
  }

  registerCall(root, parentCallId, alias, callId) {
    const { call: parent, state } = this.context(root, parentCallId);
    assert(own(state.plan.module.uses, alias) && own(state.instances, alias), `Composition instance must be selected before call ${alias}`);
    if (own(state.calls, alias)) assert(state.calls[alias] === callId, `Composition call selection for ${alias} is immutable`);
    const call = root.registry.callRecord(callId, state.ownerId);
    assert(call.instanceId === state.instances[alias] && call.parentCallId === parent.id && call.ownerId === state.ownerId, 'Composition child call ownership, instance or parent mismatch');
    assert(sameRef(call.moduleRef, state.plan.module.uses[alias].module), 'Composition child call module reference mismatch');
    const resolved = this.inputs(root, parentCallId, alias);
    assert(resolved.ready, `Composition inputs for ${alias} are not ready`);
    assert(canonical(call.inputs) === canonical(resolved.inputs), 'Composition child call inputs differ from selected wiring');
    state.calls[alias] = call.id;
    return { alias, instanceId: call.instanceId, callId: call.id };
  }

  /** Return one deterministic suggestion; host executes ordinary reviewed tools. */
  async nextStep(root, parentCallId) {
    const { call, instance: parent, state } = this.context(root, parentCallId);
    for (const alias of state.plan.order) {
      if (own(state.calls, alias)) {
        const selected = root.registry.callRecord(state.calls[alias], state.ownerId);
        assert(selected.instanceId === state.instances[alias] && selected.parentCallId === call.id, 'Persisted composition call selection mismatch');
        if (selected.status === 'succeeded' && selected.acceptance === 'accepted') continue;
        const reason = selected.status === 'succeeded' ? selected.acceptance === 'rejected' ? 'selected child output was rejected; explicit correction is required' : 'selected child output awaits caller acceptance' : CALL_TERMINAL.has(selected.status) ? 'selected child call did not succeed; explicit correction is required' : 'selected child call is still active';
        return { action: 'await', alias, instanceId: selected.instanceId, callId: selected.id, reason };
      }
      const resolved = this.inputs(root, parentCallId, alias);
      if (!resolved.ready) return { action: 'await', alias, reason: 'composition inputs are not ready', missing: resolved.missing };
      if (!own(state.instances, alias)) {
        const candidates = root.record.moduleInstances.filter(child => child.ownerId === state.ownerId && child.ownerGroupId === parent.id && child.alias === alias && child.status !== 'retired');
        assert(candidates.length <= 1, `Ambiguous composition instance for ${alias}`);
        if (candidates.length) this.registerInstance(root, parentCallId, alias, candidates[0].id);
        else return { action: 'instantiate', alias, module: clone(state.plan.module.uses[alias].module), bindings: clone(resolved.bindings.instance) };
      }
      const child = root.registry.instance(state.instances[alias], state.ownerId);
      assert(child.status !== 'retired', 'Selected composition instance is retired');
      if (child.status !== 'idle') return { action: 'await', alias, instanceId: child.id, reason: child.status === 'creating' ? 'selected child instance is creating' : 'selected child instance is busy' };
      return { action: 'call', alias, instanceId: child.id, inputs: clone(resolved.bindings.call), objective: call.objective, constraints: clone(call.constraints), acceptance: clone(call.acceptanceCriteria) };
    }
    const completedCalls = Object.fromEntries(Object.entries(state.calls).map(([alias, callId]) => [alias, root.registry.callRecord(callId)]));
    const resolved = resolveCompositionOutputs(state.plan, { parentInputs: call.inputs, completedCalls, instanceIds: state.instances, selectedCallIds: state.calls });
    return resolved.ready ? { action: 'outputs', outputs: resolved.outputs, selectedCalls: resolved.selectedCalls } : { action: 'await', reason: 'parent output contracts are not ready', missing: resolved.missing };
  }
}

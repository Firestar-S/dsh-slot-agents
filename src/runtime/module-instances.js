import { randomUUID } from 'node:crypto';
import { canonical, clone, sha256 } from '../store/canonical.js';
import { normalizeModuleSpec, normalizeExactRef } from '../module/spec.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { normalizeBindings } from '../module/ports.js';
import { assignmentOperation } from './assignment-types.js';
import { reportNotes } from './delivery-view.js';
import { normalizeAuthorization } from './capability-policies.js';
import { callIndexes } from './call-index.js';
import { ROLE } from '../core/roles.js';
import { validateMaterials } from './material-access.js';
import { normalizeResultRefs } from './result-reference.js';
import { validateReadState } from './parallel-read.js';


const MAX_QUEUED_CALLS = 32;
const CALL_TRANSITIONS = Object.freeze({
  queued: ['validating', 'failed', 'cancelled'],
  validating: ['running', 'failed', 'cancelled'],
  running: ['waiting-request', 'paused', 'succeeded', 'failed', 'cancel-requested', 'indeterminate'],
  'waiting-request': ['running', 'paused', 'failed', 'cancel-requested'],
  paused: ['running', 'failed', 'cancel-requested'],
  'cancel-requested': ['cancelled', 'succeeded', 'failed', 'indeterminate'],
});
const string = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be nonempty`);
  return value;
};
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const equal = (a, b) => canonical(a) === canonical(b);
const nullableString = (value, label) => { if (value !== null) string(value, label); };
const timestamp = (value, label) => assert(Number.isSafeInteger(value) && value >= 0, `Invalid ${label}`);
const strings = (value, label) => assert(Array.isArray(value) && value.every(item => typeof item === 'string'), `${label} must be strings`);
const queueOf = instance => {
  instance.queuedCallIds ??= [];
  return instance.queuedCallIds;
};
const sortedIds = ids => [...ids].sort();
const contractHash = call => sha256({ instanceId: call.instanceId, callId: call.id, moduleRef: call.moduleRef,
  definitionHash: call.definitionHash, bindingsHash: call.bindingsHash, objective: call.objective, inputs: call.inputs,
  constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract,
  ...(call.readOnly ? { readOnly: true } : {}),
  ...(call.isolation ? { isolation: call.isolation } : {}),
  ...(call.authorization && Object.keys(call.authorization).length ? { authorization: call.authorization } : {}) });

// Dispatch may supply unpinned refs. Registry writes and recovery require the
// resolved identity, never a copy of the result body or an unpinned selector.
export function normalizeIsolation(value, module, { requireHash = true } = {}) {
  if (value === undefined) return undefined;
  const seat = module.positions[module.entry];
  assert(seat?.role === ROLE.Agent, 'isolation requires an Agent entry');
  assert(value && typeof value === 'object' && !Array.isArray(value), 'isolation must be an object');
  const keys = Object.keys(value);
  assert(keys.length && keys.every(key => ['requireFreshSession', 'contextMode', 'materials', 'resultRefs'].includes(key)), 'Empty or unknown isolation policy');
  if (keys.includes('requireFreshSession')) assert(value.requireFreshSession === true, 'isolation.requireFreshSession must be true');
  if (keys.length === 1 && keys[0] === 'requireFreshSession') return { requireFreshSession: true };
  if (keys.includes('contextMode')) assert(value.contextMode === 'explicit', 'isolation.contextMode must be explicit');
  const policy = { requireFreshSession: true, contextMode: 'explicit' };
  if (keys.includes('materials')) {
    policy.materials = validateMaterials(value.materials);
    assert(seat.tools.allow.some(name => ['read', 'read_image', 'glob', 'grep'].includes(name) && !seat.tools.deny.includes(name)), 'isolation.materials requires a declared read, read_image, glob or grep tool');
  }
  if (keys.includes('resultRefs')) policy.resultRefs = normalizeResultRefs(value.resultRefs, { requireHash });
  return policy;
}

export function checkExplicitInputs(module, supplied, normalized) {
  for (const [name, binding] of Object.entries(normalized)) {
    assert(module.interface.inputs[name]?.binding === 'call' && Object.hasOwn(supplied, name) && binding.kind === 'inline',
      'Explicit isolation permits only explicitly supplied inline call inputs, not instance bindings, implicit defaults, references or handles');
  }
}

function callInputs(instance, inputs) {
  assert(inputs && typeof inputs === 'object' && !Array.isArray(inputs), 'Invalid call inputs');
  const callOnly = {};
  for (const [name, value] of Object.entries(inputs)) {
    if (instance.module.interface.inputs[name]?.binding === 'instance') {
      assert(Object.hasOwn(instance.bindings, name) && equal(value, instance.bindings[name]), 'Call instance bindings mismatch');
    } else callOnly[name] = value;
  }
  const normalized = normalizeBindings(instance.module.interface.inputs, callOnly, { binding: 'call', instanceBindings: instance.bindings });
  assert(equal(inputs, normalized), 'Call inputs are missing defaults, required ports, or fixed instance bindings');
  return normalized;
}

/**
 * Persistable module identity, independent of role sessions, ledger tasks and runs.
 * A Call is one instance invocation and owns its reviewed assignments; child
 * groups are separate Calls with parentCallId, never assignments. One instance
 * has at most one active Call (the rest queue). The orchestrator persists
 * mutations before emitting work and supplies ownership. No cross-instance
 * memory, automatic business retries, epochs or compensations.
 */
export class ModuleInstances {
  constructor(record, { now = Date.now, id = randomUUID } = {}) {
    this.record = record;
    this.now = now; this.id = id;
    record.moduleInstances ??= [];
    record.moduleCalls ??= [];
    for (const instance of record.moduleInstances) instance.queuedCallIds ??= [];
    this.validate();
  }
  validate() {
    // Validate the persisted data without normalizing/mutating it in place.
    canonical(this.record.moduleInstances); canonical(this.record.moduleCalls);
    const instances = this.record.moduleInstances, calls = this.record.moduleCalls;
    if (!Array.isArray(instances) || !Array.isArray(calls)) throw new Error('Invalid module registry');
    const ids = new Map(); const aliases = new Set(); const callIds = new Set();
    for (const instance of instances) {
      if (!instance || ids.has(instance.id)) throw new Error('Duplicate/invalid module instance');
      string(instance.id, 'instance id'); string(instance.ownerId, 'ownerId'); string(instance.alias, 'alias');
      nullableString(instance.ownerGroupId, 'ownerGroupId'); nullableString(instance.groupId, 'groupId');
      timestamp(instance.createdAt, 'instance createdAt');
      assert(['creating', 'idle', 'busy', 'retired'].includes(instance.status), 'Invalid instance status');
      const spec = normalizeModuleSpec(instance.module);
      assert(equal(spec, instance.module) && instance.definitionHash === sha256(spec), 'Module definitionHash mismatch');
      assert(Array.isArray(instance.activeCallIds), 'Instance activeCallIds must be an array');
      assert(instance.activeCallIds.every(value => typeof value === 'string' && value.trim()), 'Instance activeCallIds must be nonempty strings');
      assert(equal(instance.activeCallIds, sortedIds(instance.activeCallIds)), 'Instance activeCallIds must be sorted ascending');
      assert(new Set(instance.activeCallIds).size === instance.activeCallIds.length, 'Instance activeCallIds must not contain duplicates');
      assert(instance.activeCallIds.length <= 1, 'Instance activeCallIds length exceeds the one-active-call invariant');
      assert(Array.isArray(instance.queuedCallIds), 'Instance queuedCallIds must be an array');
      assert(instance.queuedCallIds.every(value => typeof value === 'string' && value.trim()), 'Instance queuedCallIds must be nonempty strings');
      assert(new Set(instance.queuedCallIds).size === instance.queuedCallIds.length, 'Instance queuedCallIds must not contain duplicates');
      assert(instance.queuedCallIds.length <= MAX_QUEUED_CALLS, `Instance call queue exceeds ${MAX_QUEUED_CALLS} entries`);
      if (instance.moduleRef !== null) {
        const ref = normalizeExactRef(instance.moduleRef);
        assert(equal(ref, instance.moduleRef) && ref.id === spec.id, 'Module reference identity mismatch');
      }
      const bindings = normalizeBindings(spec.interface.inputs, instance.bindings, { binding: 'instance' });
      assert(equal(bindings, instance.bindings) && instance.bindingsHash === sha256(bindings), 'Instance bindingsHash or normalized bindings mismatch');
      if (instance.pendingCall !== undefined) {
        assert(instance.pendingCall && typeof instance.pendingCall === 'object', 'Invalid pending call');
        assert(instance.pendingCall.isolation === undefined, 'Cannot promote an isolated call');
        string(instance.pendingCall.oldCallId, 'pendingCall.oldCallId');
        if (instance.pendingCall.promotionId !== undefined) string(instance.pendingCall.promotionId, 'pendingCall.promotionId');
        if (instance.pendingCall.waitForAcceptedCallId !== undefined) string(instance.pendingCall.waitForAcceptedCallId, 'pendingCall.waitForAcceptedCallId');
        if (instance.pendingCall.readOnly !== undefined) assert(typeof instance.pendingCall.readOnly === 'boolean', 'Invalid pending call readOnly');
        string(instance.pendingCall.objective, 'pendingCall.objective');
        assert(Array.isArray(instance.pendingCall.taskIds) && instance.pendingCall.taskIds.every(value => typeof value === 'string'), 'pendingCall.taskIds must be strings');
        strings(instance.pendingCall.constraints, 'pendingCall.constraints');
        strings(instance.pendingCall.acceptance, 'pendingCall.acceptance');
        if (instance.pendingCall.authorization !== undefined) {
          let authorization;
          try { authorization = normalizeAuthorization(instance.pendingCall.authorization); }
          catch (error) { throw new Error(`Invalid pending call authorization: ${error.message}`); }
          assert(Object.keys(authorization).length > 0 && equal(authorization, instance.pendingCall.authorization), 'Invalid pending call authorization');
        }
        callInputs(instance, instance.pendingCall.inputs);
      }
      if (instance.status === 'retired') {
        timestamp(instance.retiredAt, 'retiredAt'); string(instance.retirementReason, 'retirementReason');
      } else {
        const alias = JSON.stringify([instance.ownerId, instance.alias]);
        if (aliases.has(alias)) throw new Error('Duplicate owner alias');
        aliases.add(alias);
      }
      ids.set(instance.id, instance);
    }
    const { active, queued } = callIndexes(calls);
    for (const call of calls) {
      if (!call || callIds.has(call.id) || ids.has(call.id) || !ids.has(call.instanceId)) throw new Error('Invalid module call identity');
      string(call.id, 'call id'); callIds.add(call.id);
      const instance = ids.get(call.instanceId);
      assert(call.ownerId === instance.ownerId, 'Module call owner identity mismatch');
      nullableString(call.parentCallId, 'parentCallId'); nullableString(call.taskId, 'taskId');
      string(call.objective, 'objective'); strings(call.constraints, 'constraints'); strings(call.acceptanceCriteria, 'acceptanceCriteria');
      timestamp(call.createdAt, 'call createdAt');
      assert(!CALL_TERMINAL.has(call.status) || Number.isSafeInteger(call.finishedAt), 'Terminal call requires finishedAt');
      if (call.finishedAt !== undefined) { timestamp(call.finishedAt, 'finishedAt'); assert(CALL_TERMINAL.has(call.status), 'Active call cannot have finishedAt'); }
      if (call.startedAt !== undefined) timestamp(call.startedAt, 'startedAt');
      if (call.acceptedAt !== undefined) timestamp(call.acceptedAt, 'acceptedAt');
      if (call.readOnly !== undefined) assert(typeof call.readOnly === 'boolean', 'Invalid call readOnly');
      if (call.updatedAt !== undefined) timestamp(call.updatedAt, 'updatedAt');
      if (call.assignments !== undefined) {
        assert(Array.isArray(call.assignments), 'Invalid call assignments');
        for (const assignment of call.assignments) {
          assert(assignment && typeof assignment === 'object' && !Array.isArray(assignment), 'Invalid call assignment');
          string(assignment.id, 'assignment.id');
          // Every recorded status change carries its own instant. A scheduling
          // claim (parallel children, serial analysts) must be provable from the
          // durable record instead of from a role's self-report.
          if (assignment.at !== undefined) timestamp(assignment.at, 'assignment.at');
          if (assignment.stateAt !== undefined) {
            assert(assignment.stateAt && typeof assignment.stateAt === 'object' && !Array.isArray(assignment.stateAt), 'Invalid assignment.stateAt');
            for (const [state, at] of Object.entries(assignment.stateAt)) { string(state, 'assignment.stateAt key'); timestamp(at, `assignment.stateAt.${state}`); }
          }
          // Unknown persisted operations are structural corruption, not a future
          // extension: fail closed instead of carrying an unrunnable assignment.
          const operation = assignmentOperation(assignment.operation);
          if (assignment.status !== undefined) {
            assert(typeof assignment.status === 'string' && operation.statuses.includes(assignment.status),
              `Invalid ${assignment.operation} assignment status ${JSON.stringify(assignment.status)}`);
          }
          if (assignment.kind !== undefined) string(assignment.kind, 'assignment.kind');
          if (assignment.taskId !== undefined) string(assignment.taskId, 'assignment.taskId');
          if (assignment.workerId !== undefined) string(assignment.workerId, 'assignment.workerId');
          if (assignment.agentId !== undefined) string(assignment.agentId, 'assignment.agentId');
          if (assignment.targetAgentId !== undefined) string(assignment.targetAgentId, 'assignment.targetAgentId');
          if (assignment.subjectAgentId !== undefined) string(assignment.subjectAgentId, 'assignment.subjectAgentId');
          if (assignment.subjectAgentIds !== undefined) assert(Array.isArray(assignment.subjectAgentIds) && assignment.subjectAgentIds.every(value => typeof value === 'string'), 'assignment.subjectAgentIds must be strings');
          if (assignment.position !== undefined) string(assignment.position, 'assignment.position');
        }
      }
      if (call.promotion !== undefined) {
        assert(call.promotion && typeof call.promotion === 'object' && !Array.isArray(call.promotion), 'Invalid promotion state');
        string(call.promotion.id, 'promotion.id');
        if (call.promotion.waitForAcceptedCallId !== undefined) string(call.promotion.waitForAcceptedCallId, 'promotion.waitForAcceptedCallId');
        string(call.promotion.alias, 'promotion.alias');
        assert(Array.isArray(call.promotion.taskIds) && call.promotion.taskIds.every(value => typeof value === 'string'), 'promotion.taskIds must be strings');
        if (call.promotion.instanceId !== undefined) string(call.promotion.instanceId, 'promotion.instanceId');
        if (call.promotion.callId !== undefined) string(call.promotion.callId, 'promotion.callId');
      }
      if (!CALL_TERMINAL.has(call.status) && !Object.hasOwn(CALL_TRANSITIONS, call.status)) throw new Error('Invalid module call state');
      if (!['pending', 'accepted', 'rejected'].includes(call.acceptance)) throw new Error('Invalid output acceptance');
      if (call.acceptance !== 'pending' && call.status !== 'succeeded') throw new Error('Only succeeded output may be accepted/rejected');
      assert((queued.get(call.instanceId)?.length ?? 0) <= MAX_QUEUED_CALLS, `Call queue exceeds ${MAX_QUEUED_CALLS} entries`);
      assert((active.get(call.instanceId)?.length ?? 0) <= 1, 'Concurrent calls exceed the one-active-call invariant');
      assert(instance.status !== 'creating', 'Creating instance cannot have calls');
      assert(call.definitionHash === instance.definitionHash && call.bindingsHash === instance.bindingsHash && equal(call.moduleRef, instance.moduleRef), 'Call definition/bindings/reference identity mismatch');
      assert(equal(call.outputContract, instance.module.interface.outputs), 'Call output contract mismatch');
      callInputs(instance, call.inputs);
      if (call.isolation !== undefined) {
        assert(equal(call.isolation, normalizeIsolation(call.isolation, instance.module)), 'Invalid persisted isolation policy');
        assert(!call.handoff && !call.promotion, 'Cannot promote an isolated call');
        if (call.isolation.contextMode === 'explicit') {
          assert(call.readOnly === true, 'Explicit isolation requires readOnly');
          checkExplicitInputs(instance.module, call.inputs, call.inputs);
        }
      }
      assert(call.contractHash === contractHash(call), 'Call contractHash mismatch');
      if (call.status === 'succeeded') {
        assert(call.result?.status === 'succeeded' && Array.isArray(call.result.evidence) && Array.isArray(call.result.artifacts) && typeof call.result.summary === 'string', 'Invalid succeeded call result');
        const outputs = normalizeBindings(call.outputContract, call.result.outputs);
        assert(equal(outputs, call.result.outputs), 'Call outputs must be complete normalized bindings');
        if (call.result.attachments !== undefined) {
          assert(Array.isArray(call.result.attachments), 'Invalid call attachments');
          for (const item of call.result.attachments) {
            assert(item && typeof item === 'object' && !Array.isArray(item), 'Invalid call attachment');
            string(item.callId, 'attachment.callId');
            assert(typeof item.status === 'string' && typeof item.acceptance === 'string', 'Invalid call attachment status');
            if (item.outputs !== undefined) assert(item.outputs && typeof item.outputs === 'object' && !Array.isArray(item.outputs), 'Invalid call attachment outputs');
            if (item.evidence !== undefined) assert(Array.isArray(item.evidence), 'Invalid call attachment evidence');
            if (item.artifacts !== undefined) assert(Array.isArray(item.artifacts), 'Invalid call attachment artifacts');
            if (item.summary !== undefined) assert(typeof item.summary === 'string', 'Invalid call attachment summary');
          }
        }
        if (call.result.workResults !== undefined) {
          assert(Array.isArray(call.result.workResults), 'Invalid call workResults');
          for (const item of call.result.workResults) {
            assert(item && typeof item === 'object' && !Array.isArray(item), 'Invalid work result attachment');
            string(item.taskId, 'workResult.taskId');
            assert(item.operation === 'work' && typeof item.status === 'string', 'Invalid work result attachment status');
            if (item.outputs !== undefined) assert(item.outputs && typeof item.outputs === 'object' && !Array.isArray(item.outputs), 'Invalid work result outputs');
            if (item.evidence !== undefined) assert(Array.isArray(item.evidence), 'Invalid work result evidence');
            if (item.artifacts !== undefined) assert(Array.isArray(item.artifacts), 'Invalid work result artifacts');
            if (item.summary !== undefined) assert(typeof item.summary === 'string', 'Invalid work result summary');
          }
        }
        if (call.result.reportPath !== undefined) string(call.result.reportPath, 'reportPath');
      } else assert(call.result === undefined, 'Only succeeded call may contain result outputs');
      if (call.acceptance !== 'pending') {
        timestamp(call.acceptedAt, 'acceptedAt');
        assert(typeof call.acceptanceReason === 'string', 'Invalid output acceptance reason');
        if (call.acceptance === 'rejected') string(call.acceptanceReason, 'rejection reason');
      } else assert(call.acceptedAt === undefined && call.acceptanceReason === undefined, 'Pending output cannot have acceptance metadata');
      if (call.authorization !== undefined) {
        let authorization;
        try { authorization = normalizeAuthorization(call.authorization); }
        catch (error) { throw new Error(`Invalid call authorization: ${error.message}`); }
        assert(Object.keys(authorization).length > 0 && equal(authorization, call.authorization), 'Invalid call authorization');
      }
    }
    const callsById = new Map(calls.map(call => [call.id, call]));
    for (const call of calls) {
      const module = ids.get(call.instanceId).module;
      if (call.parallelRead || module.parallelRead) validateReadState(call, module, callsById);
    }
    for (const call of calls) if (call.parentCallId !== null) {
      const parent = callsById.get(call.parentCallId), instance = ids.get(call.instanceId);
      assert(parent && parent.instanceId !== call.instanceId, 'Invalid parent call relationship');
      if (instance.ownerGroupId !== null) assert(instance.ownerGroupId === parent.instanceId, 'Parent call owner-group relationship mismatch');
      const seen = new Set([call.id]); let ancestor = parent;
      while (ancestor) {
        assert(!seen.has(ancestor.id), 'Module parent call cycle'); seen.add(ancestor.id);
        ancestor = ancestor.parentCallId === null ? null : callsById.get(ancestor.parentCallId);
      }
    }
    for (const instance of instances) {
      const activeCallIds = sortedIds(active.get(instance.id) ?? []);
      const queuedCallIds = queued.get(instance.id) ?? [];
      if (!equal(instance.activeCallIds, activeCallIds)) throw new Error('Instance active-call mismatch');
      if (!equal(instance.queuedCallIds, queuedCallIds)) throw new Error('Instance queued-call mismatch');
      const busy = activeCallIds.length > 0 || queuedCallIds.length > 0;
      if ((instance.status === 'busy') !== busy) throw new Error('Instance busy state mismatch');
    }
    return true;
  }
  instance(id, ownerId) {
    const value = this.record.moduleInstances.find(item => item.id === id);
    if (!value) throw new Error('Unknown module instance');
    if (ownerId !== undefined && value.ownerId !== ownerId) throw new Error(`Module instance ownership mismatch: ${value.id} belongs to another group; read-only views are not exposed to this caller`);
    return value;
  }
  callRecord(callId, ownerId) {
    const call = this.record.moduleCalls.find(item => item.id === callId);
    if (!call) throw new Error('Unknown module call');
    this.instance(call.instanceId, ownerId);
    return call;
  }
  instantiate({ ownerId, ownerGroupId = null, alias, module, moduleRef = null, bindings = {} }) {
    string(ownerId, 'ownerId'); string(alias, 'alias'); nullableString(ownerGroupId, 'ownerGroupId');
    const clash = this.record.moduleInstances.find(item => item.ownerId === ownerId && item.alias === alias && item.status !== 'retired');
    if (clash) throw new Error(`Instance alias already exists for owner (${clash.id}, status ${clash.status}); retry or dispose that instance before reusing the alias`);
    const spec = normalizeModuleSpec(module);
    const reference = moduleRef === null ? null : normalizeExactRef(moduleRef);
    assert(reference === null || reference.id === spec.id, 'Module reference identity mismatch');
    const selected = normalizeBindings(spec.interface.inputs, bindings, { binding: 'instance' });
    const id = `instance-${this.id()}`;
    assert(!this.record.moduleInstances.some(item => item.id === id) && !this.record.moduleCalls.some(item => item.id === id), 'Duplicate generated module identity');
    const createdAt = this.now(); timestamp(createdAt, 'instance createdAt');
    const instance = {
      id, ownerId, ownerGroupId, alias, module: spec, moduleRef: reference,
      definitionHash: sha256(spec), bindings: selected, bindingsHash: sha256(selected),
      status: 'idle', activeCallIds: [], queuedCallIds: [], groupId: null, createdAt,
    };
    this.record.moduleInstances.push(instance);
    return clone(instance);
  }
  beginCall(instanceId, ownerId, { objective, inputs = {}, constraints = [], acceptance = [], parentCallId = null, readOnly = false, authorization = {}, isolation } = {}) {
    const instance = this.instance(instanceId, ownerId);
    if (instance.status === 'retired') throw new Error('Instance is retired');
    const activeCallIds = instance.activeCallIds, queuedCallIds = queueOf(instance);
    assert(Array.isArray(activeCallIds), 'Instance activeCallIds must be an array');
    if (instance.status === 'creating') throw new Error('Instance is busy: a creating instance cannot begin calls');
    if ((instance.status === 'busy') !== (activeCallIds.length > 0 || queuedCallIds.length > 0)) throw new Error('Instance busy state mismatch');
    // One project group has exactly one top-level Supervisor. A group therefore
    // runs at most one call at a time; parallel work is promoted into a fresh
    // project group instead of creating a second call-scoped Supervisor here.
    const startsNow = queuedCallIds.length === 0 && activeCallIds.length === 0;
    if (!startsNow && queuedCallIds.length >= MAX_QUEUED_CALLS) throw new Error(`Instance call queue is full (${MAX_QUEUED_CALLS})`);
    string(objective, 'objective');
    assert(typeof readOnly === 'boolean', 'readOnly must be boolean');
    authorization = normalizeAuthorization(authorization);
    for (const [key, value] of Object.entries({ constraints, acceptance })) if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new TypeError(`${key} must be strings`);
    const normalized = normalizeBindings(instance.module.interface.inputs, inputs, { binding: 'call', instanceBindings: instance.bindings });
    isolation = normalizeIsolation(isolation, instance.module);
    if (isolation?.contextMode === 'explicit') {
      checkExplicitInputs(instance.module, inputs, normalized);
      readOnly = true;
    }
    nullableString(parentCallId, 'parentCallId');
    if (parentCallId !== null) {
      const parent = this.callRecord(parentCallId);
      assert(parent.instanceId !== instanceId && !CALL_TERMINAL.has(parent.status), 'Invalid or terminal parent call');
      if (instance.ownerGroupId !== null) assert(instance.ownerGroupId === parent.instanceId, 'Parent call owner-group relationship mismatch');
    }
    const callId = `call-${this.id()}`;
    assert(!this.record.moduleCalls.some(item => item.id === callId) && !this.record.moduleInstances.some(item => item.id === callId), 'Duplicate generated module identity');
    const createdAt = this.now(); timestamp(createdAt, 'call createdAt');
    const call = {
      id: callId, instanceId, ownerId: instance.ownerId, parentCallId, objective, inputs: normalized,
      constraints: clone(constraints), acceptanceCriteria: clone(acceptance), outputContract: clone(instance.module.interface.outputs),
      ...(readOnly ? { readOnly: true } : {}),
      ...(isolation ? { isolation } : {}),
      ...(Object.keys(authorization).length ? { authorization: clone(authorization) } : {}),
      moduleRef: clone(instance.moduleRef), definitionHash: instance.definitionHash, bindingsHash: instance.bindingsHash,
      status: startsNow ? 'validating' : 'queued', acceptance: 'pending', taskId: null, assignments: [], createdAt,
      ...(startsNow ? {} : { queuedAt: createdAt }),
    };
    call.contractHash = contractHash(call);
    this.record.moduleCalls.push(call);
    if (startsNow) instance.activeCallIds = sortedIds([...activeCallIds, call.id]);
    else instance.queuedCallIds = [...queuedCallIds, call.id];
    instance.status = 'busy';
    return clone(call);
  }
  /** Start only the first eligible queued call; held calls stay in place. */
  dequeueEligible(instanceId, eligible = () => true) {
    const instance = this.instance(instanceId);
    const queue = queueOf(instance), active = instance.activeCallIds;
    if (!queue.length) return null;
    if (active.length > 0) return null;
    const callId = queue.find(id => {
      const candidate = this.callRecord(id);
      return !candidate.promotion && eligible(candidate);
    });
    if (!callId) return null;
    const call = this.callRecord(callId);
    if (call.status !== 'queued') throw new Error('Queued-call index mismatch');
    instance.queuedCallIds = queue.filter(id => id !== callId);
    call.status = 'validating'; call.updatedAt = this.now();
    instance.activeCallIds = sortedIds([...active, call.id]); instance.status = 'busy';
    return clone(call);
  }
  cancelQueued(callId, ownerId, reason = 'Queued call cancelled') {
    const call = this.callRecord(callId, ownerId);
    if (call.status !== 'queued') throw new Error('Only a queued call can be cancelled before start');
    const instance = this.instance(call.instanceId);
    // All cancellation paths (including task cancellation and recovery) revoke the reservation.
    for (const target of this.record.moduleInstances) {
      if (target.pendingCall?.oldCallId === callId) delete target.pendingCall;
    }
    delete call.promotion;
    instance.queuedCallIds = queueOf(instance).filter(id => id !== callId);
    call.status = 'cancelled'; call.finishedAt = this.now(); call.updatedAt = call.finishedAt; call.cancelReason = reason;
    instance.status = instance.activeCallIds.length || instance.queuedCallIds.length ? 'busy' : 'idle';
    return clone(call);
  }
  queuePosition(callId) {
    const call = this.callRecord(callId);
    if (call.status !== 'queued') return 0;
    return queueOf(this.instance(call.instanceId)).indexOf(callId) + 1;
  }
  bindRuntime(instanceId, { groupId }) {
    const instance = this.instance(instanceId);
    string(groupId, 'groupId');
    if (instance.groupId && instance.groupId !== groupId) throw new Error('Instance runtime group already bound');
    instance.groupId = groupId;
  }
  bindTask(callId, taskId) {
    const call = this.callRecord(callId);
    string(taskId, 'taskId');
    if (CALL_TERMINAL.has(call.status) || (call.taskId && call.taskId !== taskId)) throw new Error('Call task binding is immutable');
    call.taskId = taskId;
  }
  transition(callId, ownerId, next) {
    const call = this.callRecord(callId, ownerId), instance = this.instance(call.instanceId);
    if (instance.status !== 'busy' || !instance.activeCallIds.includes(call.id)) throw new Error('Inactive or late module call');
    if (!CALL_TRANSITIONS[call.status]?.includes(next)) throw new Error(`Invalid call transition ${call.status} -> ${next}`);
    if (next === 'succeeded') throw new Error('Use complete with validated outputs');
    call.status = next; call.updatedAt = this.now();
    // The first 'running' is the real dispatch instant. A later pause/resume must
    // not overwrite it, or a resumed call would look like it never ran at all.
    if (next === 'running' && call.startedAt === undefined) call.startedAt = call.updatedAt;
    if (CALL_TERMINAL.has(next)) {
      call.finishedAt = this.now();
      const activeCallIds = instance.activeCallIds.filter(id => id !== call.id);
      instance.activeCallIds = activeCallIds; instance.status = activeCallIds.length || queueOf(instance).length ? 'busy' : 'idle';
    }
    return clone(call);
  }
  complete(callId, { outputs = {}, evidence = [], artifacts = [], summary = '', attachments = [], workResults = [], reportPath, nextAction, verificationGap } = {}) {
    const call = this.callRecord(callId), instance = this.instance(call.instanceId);
    if (instance.status !== 'busy' || !instance.activeCallIds.includes(call.id) || !CALL_TRANSITIONS[call.status]?.includes('succeeded')) throw new Error('Inactive, late or non-running module call result');
    // Output ports have no instance/call binding phase; all are checked here.
    const normalized = normalizeBindings(call.outputContract, outputs);
    if (!Array.isArray(evidence) || !Array.isArray(artifacts) || !Array.isArray(attachments) || !Array.isArray(workResults) || typeof summary !== 'string') throw new TypeError('Invalid module result');
    if (reportPath !== undefined) string(reportPath, 'reportPath');
    call.result = { status: 'succeeded', outputs: normalized, evidence: clone(evidence), artifacts: clone(artifacts), summary, ...reportNotes({ nextAction, verificationGap }),
      ...(attachments.length ? { attachments: clone(attachments) } : {}),
      ...(workResults.length ? { workResults: clone(workResults) } : {}),
      ...(reportPath ? { reportPath } : {}) };
    call.status = 'succeeded'; call.finishedAt = this.now();
    const activeCallIds = instance.activeCallIds.filter(id => id !== call.id);
    instance.activeCallIds = activeCallIds; instance.status = activeCallIds.length || queueOf(instance).length ? 'busy' : 'idle';
    return clone(call);
  }
  accept(callId, ownerId, decision, reason = '') {
    const call = this.callRecord(callId, ownerId);
    if (call.status !== 'succeeded' || call.acceptance !== 'pending') throw new Error('Output is not awaiting acceptance');
    if (!['accept', 'reject'].includes(decision)) throw new Error('Invalid output decision');
    if (decision === 'reject') string(reason, 'rejection reason');
    call.acceptance = decision === 'accept' ? 'accepted' : 'rejected';
    call.acceptanceReason = reason; call.acceptedAt = this.now();
    return clone(call);
  }
  output(callId, { requireAccepted = true } = {}) {
    const call = this.callRecord(callId);
    if (call.status !== 'succeeded' || (requireAccepted && call.acceptance !== 'accepted')) throw new Error('Call output is not consumable');
    return clone(call.result);
  }
  retire(instanceId, ownerId, reason = 'Owning task group retired', batchId = randomUUID()) {
    const instance = this.instance(instanceId, ownerId);
    if (queueOf(instance).length) throw new Error('Cancel all queued calls before retiring instance');
    if (instance.status === 'busy') throw new Error('Finish or cancel all active calls before retiring instance');
    if (instance.status !== 'retired') {
      instance.retirementBatchId = string(batchId, 'retirement batch');
      instance.status = 'retired'; instance.retiredAt = this.now(); instance.retirementReason = reason;
    }
    return clone(instance);
  }
  /** Turn a retired instance back into an idle seat. Role sessions are resumed by
   * the runtime; this registry mutation only owns the durable status transition. */
  reactivate(instanceId, ownerId, reason = 'Task continuation', { checkOnly = false } = {}) {
    const instance = this.instance(instanceId, ownerId);
    if (instance.status !== 'retired') throw new Error('Instance is not retired');
    if (this.record.moduleInstances.some(item => item.ownerId === instance.ownerId && item.alias === instance.alias && item.status !== 'retired'))
      throw new Error(`Instance alias "${instance.alias}" already exists for owner`);
    if ((instance.activeCallIds ?? []).length) throw new Error('Instance still has active calls');
    if (queueOf(instance).length) throw new Error('Instance still has queued calls');
    const children = this.record.moduleInstances.filter(child => child.ownerGroupId === instanceId && child.status !== 'retired');
    if (children.some(child => ['busy', 'creating'].includes(child.status))) throw new Error('Settle child instances before reactivation');
    if (checkOnly) return;
    instance.retirementHistory = [...(instance.retirementHistory ?? []), {
      retiredAt: instance.retiredAt ?? null, retirementReason: instance.retirementReason ?? null,
      reactivatedAt: this.now(), reason }];
    delete instance.retiredAt; delete instance.retirementReason; delete instance.retirementBatchId;
    instance.status = 'idle'; instance.activeCallIds = [];
    return clone(instance);
  }
  inspect(instanceId, ownerId) {
    const instance = this.instance(instanceId, ownerId);
    // Call timings travel with the summary: an instance view is how a caller accounts
    // for a group's scheduling, so dropping them here would make the projection unable
    // to answer "when did this run?" even though the registry knows.
    return clone({ ...instance, calls: this.record.moduleCalls.filter(call => call.instanceId === instanceId).map(call => ({
      id: call.id, status: call.status, acceptance: call.acceptance, taskId: call.taskId,
      ...(call.createdAt !== undefined ? { createdAt: call.createdAt } : {}),
      ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
      ...(call.finishedAt !== undefined ? { finishedAt: call.finishedAt } : {}) })) });
  }
}

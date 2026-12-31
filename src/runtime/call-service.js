import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { normalizeBindings } from '../module/ports.js';
import { canonical } from '../store/canonical.js';
import { stageChildCalls } from './call-batch.js';
import { checkExplicitInputs, normalizeIsolation } from './module-instances.js';
import { resolveResultRefs } from './result-reference.js';

export class CallService {
  constructor(ports) { this.ports = ports; }

  /** Catch an invented exact package reference before it becomes a reviewed
   * call. The Coordinator may describe modules by id freely; only a literal
   * `{id, revision, hash}` triple is checked, and it must resolve in at least
   * one library kind (module, skill or document). */
  async assertObjectiveRefs(root, objective, constraints = []) {
    const text = [objective, ...(Array.isArray(constraints) ? constraints : [])]
      .filter(value => typeof value === 'string').join('\n');
    const pattern = /\bid\s*[:=]\s*([A-Za-z0-9][A-Za-z0-9._-]*)[\s,，]*revision\s*[:=]\s*(\d+)[\s,，]*hash\s*[:=]\s*([0-9a-f]{64})/gi;
    const seen = new Set();
    for (const match of text.matchAll(pattern)) {
      const id = match[1], revision = Number(match[2]), hash = match[3].toLowerCase();
      const key = `${id}@${revision}:${hash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (!Number.isSafeInteger(revision) || revision < 1) {
        throw new Error(`Call objective pins an invalid revision for ${id}: ${match[2]}`);
      }
      let resolved = false;
      for (const kind of ['modules', 'skills', 'documents', 'tools']) {
        try { await root.library.resolve(kind, { id, revision, hash }); resolved = true; break; } catch { /* try the next kind */ }
      }
      if (!resolved) {
        throw new Error(`Call objective pins an unresolved exact package reference ${id}@${revision} (${hash.slice(0, 12)}…); query the exact ref before dispatching and never invent a revision or hash`);
      }
    }
  }
  /** Validation-only call preparation. Never creates a call, task or delivery. */
  async prepareCall(root, member, { instanceId, objective, inputs = {}, constraints = [], acceptance = [], taskIds, readOnly = false, authorization = {}, isolation }, reservation) {
    if (typeof readOnly !== 'boolean') throw new Error('call_module readOnly must be boolean');
    const ownerId = this.ports.owner(root, member), instance = root.registry.instance(instanceId, ownerId);
    // Only the queue holds the live record. A persisted starting flag is never a grant.
    if (instance.pendingCall !== reservation?.pending) {
      throw new Error('Promotion is already starting a call for this instance; wait for promotion-ready instead of dispatching another call');
    }
    if (Object.keys(instance.module.interface.inputs ?? {}).length === 0 &&
        inputs && typeof inputs === 'object' && !Array.isArray(inputs) && Object.keys(inputs).length) {
      throw new Error(`Module ${instance.alias} declares no call inputs; unknown input(s): ${Object.keys(inputs).join(', ')}. Put the content in objective or constraints instead of inputs`);
    }
    await this.assertObjectiveRefs(root, objective, constraints);
    if (reservation) {
      const { source, pending } = reservation;
      if (source.isolation !== undefined || pending.isolation !== undefined || isolation !== undefined) throw new Error('Cannot promote an isolated call');
      readOnly ||= source.readOnly === true || pending.readOnly === true;
      authorization = source.authorization ?? {};
    }
    // Validate and resolve every referenced input before acquiring an active call
    // slot or creating a ledger task. This includes ports not consumed by entry:
    // a later worker must not discover a fabricated reference after approval.
    const selectedInputs = normalizeBindings(instance.module.interface.inputs, inputs, { binding: 'call', instanceBindings: instance.bindings });
    if (instance.module.parallelRead) {
      if (!selectedInputs.material?.value?.trim() || Object.keys(authorization).length) throw new Error('parallelRead requires nonempty inline material without grants');
      readOnly = true;
    }
    isolation = normalizeIsolation(isolation, instance.module, { requireHash: false });
    if (isolation?.contextMode === 'explicit') {
      readOnly = true;
      checkExplicitInputs(instance.module, inputs, selectedInputs);
      if (isolation.resultRefs) {
        isolation.resultRefs = resolveResultRefs(root, ownerId, isolation.resultRefs).map(({ callId, taskId, resultHash }) =>
          ({ callId, ...(taskId ? { taskId } : {}), resultHash }));
      }
    }
    for (const [name, value] of Object.entries(selectedInputs)) {
      if (value.kind !== 'reference') continue;
      const kind = { document: 'documents', skill: 'skills', module: 'modules' }[instance.module.interface.inputs[name].type];
      if (kind) await root.library.resolve(kind, value.ref);
    }
    const entryName = instance.module.entry, entryRole = instance.module.positions[entryName]?.role;
    const entryAgent = entryRole === ROLE.Agent;
    const supervisorPosition = Object.entries(instance.module.positions).find(([, position]) => position.role === ROLE.Supervisor)?.[0];
    // Compile opaque domain requests before a queued/active call or ledger task
    // exists. Unknown namespaces and malformed grants reject dispatch.
    const compiledCapabilities = this.ports.compileCapabilities(root, { instanceId: instance.id, definitionHash: instance.definitionHash, authorization });
    authorization = compiledCapabilities.request;
    let compositionAlias = null;
    if (member.role === ROLE.Supervisor && member.assignment?.callId) {
      const parent = root.registry.callRecord(member.assignment.callId);
      readOnly ||= parent.readOnly === true;
      compositionAlias = parent.composition && Object.entries(parent.composition.instances).find(([, id]) => id === instanceId)?.[0] || null;
      if (compositionAlias) {
        const expected = this.ports.composition.inputs(root, parent.id, compositionAlias);
        if (!expected.ready || canonical(selectedInputs) !== canonical(expected.inputs)) throw new Error('Composition call inputs do not match selected upstream outputs');
        if (parent.composition.calls[compositionAlias]) throw new Error('Composition call selection is already fixed');
      }
    }
    if (isolation?.contextMode !== 'explicit' && Object.values(instance.module.positions).some(p => p.permissions))
      this.ports.checkPermissions(root, instance);
    const projected = await this.ports.projectInputs(root, instance.module, entryAgent ? entryName : supervisorPosition, selectedInputs, instance.id, readOnly, { readOnly, authorization, isolation });
    return { ownerId, instance, objective, inputs, constraints, acceptance, taskIds, readOnly, authorization, isolation, entryAgent, projected, compositionAlias };
  }
  async commitCall(root, member, prepared) {
    const { ownerId, instance, objective, inputs, constraints, acceptance, taskIds, readOnly, authorization, entryAgent, projected, compositionAlias } = prepared;
    const call = root.registry.beginCall(instance.id, ownerId, { objective, inputs, constraints, acceptance, parentCallId: member.assignment?.callId ?? null, readOnly, authorization, isolation: prepared.isolation });
    if (prepared.reservation) {
      const { pending, handoff } = prepared.reservation;
      pending.targetCallId = call.id; // a crash after this point must never start a second replacement
      if (handoff) root.registry.callRecord(call.id).handoff = handoff;
    }
    root.context?.link('call', call.id, this.ports.linkTargets(root, member, taskIds));
    const task = await this.ports.task(root, ownerId, entryAgent ? ROLE.Agent : ROLE.Supervisor, objective, { instanceId: instance.id, callId: call.id, contractHash: call.contractHash,
      definitionHash: instance.definitionHash, moduleRef: instance.moduleRef, inputs: call.inputs, outputContract: call.outputContract }, { constraints, acceptance });
    root.registry.bindTask(call.id, task.id);
    if (compositionAlias) this.ports.composition.registerCall(root, member.assignment.callId, compositionAlias, call.id);
    if (call.status === 'queued') {
      return { callId: call.id, instanceId: instance.id, status: 'queued', position: root.registry.queuePosition(call.id) };
    }
    try {
      return await this.launch(root, root.registry.callRecord(call.id), projected);
    } catch (error) {
      // FIFO has its own failure path; child launches are staged atomically.
      // Do not leave an unusable top-level isolated session occupying the slot.
      if (call.isolation && !call.parentCallId) {
        const current = root.registry.callRecord(call.id);
        if (!CALL_TERMINAL.has(current.status)) root.registry.transition(call.id, ownerId, 'failed');
        root.monitor.stop(current, 'Isolated entry Agent failed to start');
        await root.ledger.cancelTask(task.id, { reason: 'Isolated entry Agent failed to start', actorId: ownerId });
      }
      throw error;
    }
  }
  async startApproved(root, call, projected) {
    const { module } = root.registry.instance(call.instanceId);
    if (module.positions[module.entry]?.role === ROLE.Agent) {
      const inputs = projected ?? await this.ports.callProjection(root, call.id, module.entry);
      return this.ports.startEntryCall(root, call.id, inputs);
    }
    return this.ports.startCall(root, call.id, projected);
  }
  /** Queue position never changes who approves a call. */
  async launch(root, call, projected) {
    root.monitor.register(call);
    let review;
    if (call.parentCallId) {
      const parent = root.registry.callRecord(call.parentCallId);
      if (CALL_TERMINAL.has(parent.status)) throw new Error('Parent call ended before this queued call could start');
      const task = root.ledger.getTask(parent.taskId);
      const supervisor = this.ports.member(task.dispatch?.agentId ?? task.boundAgentId);
      if (supervisor?.role !== ROLE.Supervisor || supervisor.id !== call.ownerId) {
        throw new Error('Parent Supervisor is not available for this queued call');
      }
      review = await this.ports.reviewGate(root, supervisor, root.ledger.getTask(call.taskId), {
        callId: parent.id, instanceId: parent.instanceId, operation: 'call', targetCallId: call.id,
      });
    } else await this.startApproved(root, call, projected);
    const actual = root.registry.callRecord(call.id);
    const status = review?.status === 'awaiting-review' ? review.status : actual.status;
    return { callId: call.id, instanceId: call.instanceId, status };
  }
  async call(root, member, spec, reservation) {
    const prepared = await this.prepareCall(root, member, spec, reservation);
    if (reservation) {
      reservation.validate(); // after async projection, immediately before acquiring the call slot
      prepared.reservation = reservation;
    }
    this.ports.assertChildCallCapacity(root, member, 1);
    if (member.role === ROLE.Supervisor) return (await this.commitBatch(root, member, [prepared]))[0];
    return this.commitCall(root, member, prepared);
  }
  /** All children share one isolated write set. Host handoff is deferred until
   * the enclosing tool saves the merged record and the delivery queue drains. */
  async callChildren(root, member, args) {
    if (member.role !== ROLE.Supervisor || !member.assignment?.callId) throw new Error('Only the immediate parent Supervisor may launch child calls');
    if (!Array.isArray(args.calls) || !args.calls.length) throw new Error('call_children requires a non-empty calls array');
    this.ports.assertChildCallCapacity(root, member, args.calls.length);
    const prepared = [], aliases = new Set();
    for (const spec of args.calls) {
      const item = await this.prepareCall(root, member, spec);
      if (item.compositionAlias) {
        if (aliases.has(item.compositionAlias)) throw new Error(`Duplicate composition alias ${item.compositionAlias} in one batch`);
        aliases.add(item.compositionAlias);
      }
      prepared.push(item);
    }
    return { status: 'launched', calls: await this.commitBatch(root, member, prepared) };
  }
  async replaceReader(root, member, spec, replacement) {
    this.ports.assertChildCallCapacity(root, member, 1);
    const instance = root.registry.instance(spec.instanceId, member.id);
    const batch = stageChildCalls(root, member.assignment.callId, [{ instance }], replacement);
    const prepared = await this.prepareCall(batch.root, member, spec);
    if (prepared.compositionAlias !== replacement.alias) throw new Error('Reader alias mismatch');
    return this.commitBatch(root, member, [prepared], batch);
  }
  async commitBatch(root, member, prepared, batch = stageChildCalls(root, member.assignment.callId, prepared)) {
    const calls = [];
    for (const item of prepared) calls.push(await this.commitCall(batch.root, member, item));
    batch.publish();
    await batch.startDeferred();
    for (const item of calls) {
      if (item.status === 'validating') item.status = root.registry.callRecord(item.callId).status;
    }
    return calls;
  }
}

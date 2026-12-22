import { randomUUID } from 'node:crypto';
import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { clone } from '../store/canonical.js';
import { callHeld } from './task-control.js';

export class CallQueue {
  constructor(ports) { this.ports = ports; }

  /** FIFO drain. Every project group starts exactly one top-level call at a
   * time; parallel work is promoted into a fresh full group. */
  async drainQueuedCalls(root) {
    if (root.record.paused || !root.record.enabled) return;
    for (const instance of root.record.moduleInstances) {
      if (!instance.queuedCallIds?.length) continue;
      while (instance.queuedCallIds.length && !instance.activeCallIds.length) {
        // Do not take the FIFO entry until the last turn releases its seat.
        // Dequeue has already changed the call to validating, so catching a
        // busy error after dequeue would leave it stuck outside the queue.
        if (this.ports.supervisorBusy(root, instance.id)) break;
        const next = root.registry.dequeueEligible(instance.id, call => !callHeld(root, call) && !call.promotion);
        if (!next) break;
        try {
          await this.ports.launch(root, next);
        } catch (error) {
          const current = root.registry.callRecord(next.id);
          if (!CALL_TERMINAL.has(current.status)) root.registry.transition(next.id, next.ownerId, 'failed');
          root.monitor.stop(next, 'Queued call failed to start');
          const task = next.taskId && root.ledger.listTasks().find(item => item.id === next.taskId);
          if (task && !['completed', 'cancelled', 'archived'].includes(task.status)) {
            await root.ledger.cancelTask(task.id, { reason: `Queued call could not start: ${error.message}`, actorId: next.ownerId });
          }
          const failed = root.registry.callRecord(next.id);
          if (!this.ports.enqueueParentCall(root, failed, { childCallId: failed.id, childCallFailed: { callId: failed.id, reason: 'start-failed', error: error.message } })) {
            this.ports.send(root, root.coordinator.row, root.id, { purpose: 'call-queue-failed', callId: next.id, instanceId: next.instanceId, error: error.message });
          }
        }
      }
    }
  }
  promotionAlias(root, base, requested) {
    if (requested !== undefined) {
      if (typeof requested !== 'string' || !requested.trim()) throw new Error('Promotion alias must be a nonempty string');
      return requested;
    }
    let name = `${base}-p`, n = 1;
    while (root.record.moduleInstances.some(instance => instance.ownerId === root.id && instance.alias === name && instance.status !== 'retired')) {
      name = `${base}-p${n++}`;
    }
    return name;
  }
  /** Start a promoted queued call in a fresh full project group. */
  async promote(root, member, { callId, reason, alias, objective, inputs, constraints, acceptance }) {
    if (member.role !== ROLE.Coordinator) throw new Error('Only the Coordinator may promote a queued call into a new project group');
    const ownerId = this.ports.owner(root, member), call = root.registry.callRecord(callId, ownerId);
    if (call.isolation !== undefined) throw new Error('Cannot promote an isolated call; use the existing FIFO queue');
    if (call.promotion?.callId) {
      return { callId, status: 'spawned', instanceId: call.promotion.instanceId, newCallId: call.promotion.callId, alias: call.promotion.alias, alreadyPromoted: true };
    }
    if (call.promotion) return { callId, status: 'spawning', instanceId: call.promotion.instanceId ?? null, alias: call.promotion.alias, waitForPromotionReady: true };
    if (call.status !== 'queued') return { callId, status: call.status, alreadyStarted: true };
    if (callHeld(root, call)) throw new Error('Task is paused; the queued call is held until the task is resumed');
    if (call.parentCallId) throw new Error('Only root-owned queued calls can be promoted into a new project group');
    const instance = root.registry.instance(call.instanceId);
    if (instance.ownerId !== root.id) throw new Error('Only root-owned queued calls can be promoted into a new project group');
    const taskIds = clone(root.context?.forCall(call.id) ?? []);
    const newAlias = this.promotionAlias(root, instance.alias, alias);
    call.promotion = { id: `promotion-${randomUUID()}`, alias: newAlias, taskIds, createdAt: Date.now() };
    try {
      const created = await this.ports.instantiate(root, member, { module: instance.moduleRef ?? instance.module, alias: newAlias, bindings: instance.bindings, taskIds });
      const next = root.registry.instance(created.instanceId);
      // A promoted call may carry a corrected objective/inputs when the queued
      // call became stale while it waited. Omitted fields keep the queued value.
      next.pendingCall = { oldCallId: call.id, taskIds: clone(taskIds),
        objective: typeof objective === 'string' && objective.trim() ? objective : call.objective,
        inputs: inputs && typeof inputs === 'object' && !Array.isArray(inputs) ? clone(inputs) : clone(call.inputs),
        constraints: Array.isArray(constraints) ? clone(constraints) : clone(call.constraints),
        acceptance: Array.isArray(acceptance) ? clone(acceptance) : clone(call.acceptanceCriteria),
        ...(call.authorization ? { authorization: clone(call.authorization) } : {}), createdAt: Date.now() };
      call.promotion.instanceId = next.id;
      root.context?.link('instance', next.id, taskIds);
      await this.ports.save(root);
      return { callId, status: 'spawning', instanceId: next.id, alias: newAlias, newCallId: null,
        waitForPromotionReady: true, note: 'The new group is being provisioned; its call starts automatically. Wait for promotion-ready and do not dispatch another call to this instance.' };
    } catch (error) {
      delete call.promotion;
      await this.ports.save(root);
      throw error;
    }
  }
  /** Resume pending promotions whose new group is already idle, and cancel the
   * old queued call only after the new call has started successfully. */
  async startPendingPromotions(root) {
    for (const instance of root.record.moduleInstances) {
      if (instance.status !== 'idle' || !instance.pendingCall) continue;
      const pending = instance.pendingCall;
      const oldCall = root.record.moduleCalls.find(call => call.id === pending.oldCallId);
      if (pending.isolation !== undefined || oldCall?.isolation !== undefined) throw new Error('Cannot promote an isolated call');
      if (oldCall && callHeld(root, oldCall)) continue;
      let createdCallId = null;
      instance.startingPendingCall = true;
      try {
        // The promoted call already carries the complete normalized input set,
        // including instance-bound values. Those values live on the new
        // instance's immutable bindings; only call-bound inputs may be submitted
        // to `call` again.
        const callOnlyInputs = Object.fromEntries(Object.entries(pending.inputs).filter(([name]) => instance.module.interface.inputs[name]?.binding !== 'instance'));
        const created = await this.ports.call(root, root.coordinator, { instanceId: instance.id, objective: pending.objective,
          inputs: callOnlyInputs, constraints: pending.constraints, acceptance: pending.acceptance, taskIds: pending.taskIds,
          ...(pending.authorization ? { authorization: pending.authorization } : {}) });
        delete instance.startingPendingCall;
        createdCallId = created.callId;
        delete instance.pendingCall;
        root.context?.link('call', created.callId, pending.taskIds);
        const promotion = oldCall?.promotion ? clone(oldCall.promotion) : null;
        if (oldCall && oldCall.status === 'queued') {
          await this.ports.cancelCall(root, root.coordinator, oldCall.id, `Promoted to new project group ${instance.alias}`, { drain: false });
        }
        if (oldCall && promotion) oldCall.promotion = { ...promotion, callId: created.callId };
        this.ports.send(root, root.coordinator.row, root.id, { purpose: 'promotion-ready', oldCallId: oldCall?.id ?? null,
          instanceId: instance.id, callId: created.callId, alias: instance.alias });
      } catch (error) {
        delete instance.startingPendingCall;
        if (createdCallId) {
          try { await this.ports.cancelCall(root, root.coordinator, createdCallId, 'Promotion failed', { drain: false }); }
          catch (failure) {
            root.record.paused = true;
            root.record.pauseReason = `Promotion cleanup failed for ${createdCallId}: ${failure.message}`;
            await this.ports.save(root);
            throw new AggregateError([error, failure], root.record.pauseReason);
          }
        }
        delete instance.pendingCall;
        if (oldCall?.promotion) delete oldCall.promotion;
        this.ports.send(root, root.coordinator.row, root.id, { purpose: 'promotion-failed', oldCallId: oldCall?.id ?? null,
          instanceId: instance.id, alias: instance.alias, error: error.message });
      }
    }
  }
}

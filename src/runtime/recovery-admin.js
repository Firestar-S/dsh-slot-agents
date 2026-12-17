import { ROLE } from '../core/roles.js';
import { DELIVERY_PENDING } from '../core/taxonomy.js';
import { inspectRecovery, recoveryPlan } from './module-recovery.js';

/** Explicit human recovery. It never replays sent work or rolls back effects. */
export class RecoveryAdmin {
  constructor(runtime) { this.runtime = runtime; }

  async apply(root, member, args) {
    const runtime = this.runtime;
    if (member !== root.coordinator) throw new Error('Exact root Coordinator required for recovery');
    const plan = recoveryPlan({ ...root, members: runtime.members }, { ...args, actorId: member.id });
    // A model may not decide by itself that an uncertain call is safe to throw
    // away. Validate the exact call first, then require the human-confirmation
    // flag. The human-facing recovery panel sets it after its confirm dialog;
    // the Coordinator must ask the user before setting it.
    if (args.decision === 'abandon-call' && args.confirmUserDecision !== true) {
      throw new Error('Abandoning an uncertain call requires an explicit human decision; ask the user first, then retry with confirmUserDecision:true and the exact reason.');
    }
    for (const taskId of plan.cancelTaskIds ?? []) {
      const task = root.ledger.listTasks().find(item => item.id === taskId);
      if (task && !['completed', 'cancelled', 'archived'].includes(task.status)) {
        await root.ledger.cancelTask(task.id, { reason: args.reason, actorId: root.id });
      }
    }
    for (const queryId of plan.queryIds ?? []) {
      const query = root.record.queries?.find(item => item.id === queryId);
      if (query && !query.status) { query.status = 'failed'; query.result = { status: 'incomplete', summary: 'Abandoned by the user; no report was received', sources: [], coverage: [] }; }
    }
    for (const deliveryId of plan.cancelDeliveryIds) {
      const delivery = root.record.deliveries.find(item => item.id === deliveryId);
      if (!delivery) continue;
      delivery.state = 'cancelled'; delivery.cancelledAt = Date.now();
      const live = runtime.members.get(delivery.sessionId);
      if (live && live.busy && live.deliveryId === delivery.id) { live.assignment = null; live.busy = false; live.submitted = false; }
      if (live?.role === ROLE.Clerk) await runtime.revokeMember(root, live);
    }
    for (const callId of [...plan.abandonCallIds].reverse()) {
      const call = root.registry.callRecord(callId);
      if (call.status === 'queued') {
        root.registry.cancelQueued(call.id, call.ownerId, args.reason);
        call.recovery = { decision: 'abandon', reason: args.reason, at: Date.now(), externalEffectsRolledBack: false };
        continue;
      }
      const next = call.status === 'validating' ? 'failed' : 'indeterminate';
      if (call.status === 'paused' || call.status === 'waiting-request') root.registry.transition(callId, call.ownerId, 'running');
      root.registry.transition(callId, call.ownerId, next);
      call.recovery = { decision: 'abandon', reason: args.reason, at: Date.now(), externalEffectsRolledBack: false };
      for (const task of root.ledger.listTasks().filter(task => task.definition.context?.callId === callId)) {
        if (!['completed', 'cancelled', 'archived'].includes(task.status)) await root.ledger.cancelTask(task.id, { reason: args.reason, actorId: root.id });
      }
      for (const delivery of root.record.deliveries) if (delivery.callId === callId && DELIVERY_PENDING.has(delivery.state)) delivery.state = 'cancelled';
      for (const active of runtime.instanceSessions(root, call.instanceId)) if (active.assignment?.callId === callId) {
        active.row.agent.cancel?.({ kind: 'hook', reason: args.reason });
        active.assignment = null; active.busy = false; active.submitted = false;
      }
      for (const request of root.record.requests) if (request.assignment?.callId === callId && request.status === 'open') request.status = 'abandoned';
    }
    const facts = inspectRecovery({ ...root, members: runtime.members });
    if (facts.canResumeQueued) { root.record.paused = false; root.record.pauseReason = null; root.record.pauseNotice = null; }
    await runtime.drainQueuedCalls(root);
    root.record.recoveries ??= [];
    root.record.recoveries.push({ ...plan, at: Date.now(), ...(args.confirmUserDecision === true ? { userConfirmed: true } : {}) });
    return { ...plan, paused: root.record.paused, facts };
  }
}

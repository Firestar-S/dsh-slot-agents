import { ROLE } from '../core/roles.js';
import { DELIVERY_PENDING } from '../core/taxonomy.js';
import { inspectRecovery, recoveryPlan } from './module-recovery.js';
import { randomUUID } from 'node:crypto';
import { sha256 } from '../store/canonical.js';

function recoveryLabel(root, plan) {
  const call = root.record.moduleCalls?.find(item => item.id === plan.abandonCallIds[0]);
  const delivery = root.record.deliveries?.find(item => item.id === plan.cancelDeliveryIds[0]);
  const instanceId = call?.instanceId ?? delivery?.assignment?.instanceId ?? delivery?.assignment?.targetInstanceId;
  const group = root.record.moduleInstances?.find(item => item.id === instanceId)?.alias;
  const label = group || call?.objective || (delivery?.assignment?.purpose === 'query' ? '资料查询' : '独立投递');
  return String(label).replace(/\s+/g, ' ').slice(0, 100);
}

// Bind the owner decision to execution facts, not unrelated telemetry or saves.
function recoveryVersion(root, plan) {
  const { moduleCalls = [], moduleInstances = [], requests = [], deliveries = [], userPaused = false, paused, pauseReason = null } = root.record;
  const affected = new Set(plan.abandonCallIds);
  return sha256({ plan, paused, pauseReason, userPaused, label: recoveryLabel(root, plan),
    calls: moduleCalls.filter(call => affected.has(call.id)),
    pending: moduleInstances.filter(instance => affected.has(instance.pendingCall?.oldCallId)).map(instance => instance.pendingCall),
    requests: requests.filter(request => affected.has(request.assignment?.callId)),
    deliveries: deliveries.filter(delivery => plan.cancelDeliveryIds.includes(delivery.id)),
    tasks: plan.cancelTaskIds.map(id => root.ledger.getTask(id)?.status ?? null) });
}

// Cancel before clearing assignments. Never wait for a turn-end inside the root serial lock.
function stopAffected(runtime, root, plan) {
  const targets = new Set();
  for (const id of plan.cancelDeliveryIds) {
    const delivery = root.record.deliveries.find(item => item.id === id);
    const live = runtime.members.get(delivery.sessionId);
    if (live?.busy && live.deliveryId === id) targets.add(live);
  }
  for (const id of plan.abandonCallIds) {
    const call = root.registry.callRecord(id);
    for (const live of runtime.instanceSessions(root, call.instanceId)) {
      if (live.assignment?.callId === id) targets.add(live);
    }
  }
  for (const live of targets) {
    const agent = live.row?.agent;
    if (agent?.status !== 'idle') agent?.cancel?.({ kind: 'hook', reason: plan.reason });
  }
  if ([...targets].some(live => live.row?.agent?.status !== 'idle')) {
    throw new Error('尚未确认原执行已停止，团队仍暂停。请检查岗位状态，待执行停止后重新预览并确认。');
  }
}

// An immediate check of the root gate, not evidence of a successful turn.
function verifyScheduling(root, facts, beforeDrain) {
  const userPaused = Boolean(root.record.userPaused);
  const schedulingOpen = facts.enabled && !facts.paused && !userPaused;
  const queued = new Set(beforeDrain.queuedCalls.map(item => item.callId));
  const failedStarts = (root.record.moduleCalls ?? []).filter(call => queued.has(call.id) && call.status === 'failed').length;
  const summary = [!facts.enabled ? '团队已停用，调度未开放。' : facts.paused ? '团队仍暂停，请查看恢复依据。'
    : userPaused ? '用户手动暂停仍有效，调度未开放。' : '团队调度已开放。'];
  if (failedStarts) summary.push(`${failedStarts} 项排队工作启动失败。`);
  if (facts.queuedCalls.length) summary.push(`仍有 ${facts.queuedCalls.length} 项工作排队。`);
  summary.push('业务进展尚未证实。');
  return { schedulingOpen, userPaused, failedStarts, queuedCount: facts.queuedCalls.length, summary: summary.join('') };
}

/** Explicit human recovery. It never replays sent work or rolls back effects. */
export class RecoveryAdmin {
  constructor(runtime) { this.runtime = runtime; }

  #previews = new WeakMap();

  // Only called by the authenticated dashboard, never via a model tool port.
  preview(root, args) {
    if (!root.record.paused || !['abandon-call', 'abandon-delivery'].includes(args.decision)) throw new Error('Select a paused recovery target');
    const plan = recoveryPlan({ ...root, members: this.runtime.members }, { ...args, actorId: root.id });
    const token = randomUUID(), fingerprint = recoveryVersion(root, plan);
    this.#previews.set(root, { token, fingerprint, expiresAt: Date.now() + 120000 });
    return { token, fingerprint, label: recoveryLabel(root, plan), callIds: plan.abandonCallIds, deliveryIds: plan.cancelDeliveryIds, taskIds: plan.cancelTaskIds };
  }

  async confirm(root, args, token) {
    const preview = this.#previews.get(root);
    if (!preview || token !== preview.token) throw new Error('恢复确认已失效，请重新预览并确认。');
    this.#previews.delete(root);
    if (Date.now() >= preview.expiresAt || !root.record.paused) throw new Error('恢复预览已过期或暂停状态已变化，请重新预览并确认。');
    return this.#apply(root, root.coordinator, args, preview.fingerprint);
  }

  async apply(root, member, args) { return this.#apply(root, member, args, null); }

  async #apply(root, member, args, fingerprint) {
    const runtime = this.runtime;
    if (member !== root.coordinator) throw new Error('Exact root Coordinator required for recovery');
    const plan = recoveryPlan({ ...root, members: runtime.members }, { ...args, actorId: member.id });
    if (fingerprint && fingerprint !== recoveryVersion(root, plan)) throw new Error('恢复目标或影响范围已变化，请重新预览并确认。');
    if (!fingerprint && plan.decision !== 'resume-queued') throw new Error('Abandonment requires an explicit human decision in the Slot Agents dashboard');
    if (fingerprint) stopAffected(runtime, root, plan);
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
        active.assignment = null; active.busy = false; active.submitted = false;
      }
      for (const request of root.record.requests) if (request.assignment?.callId === callId && request.status === 'open') request.status = 'abandoned';
    }
    const beforeDrain = inspectRecovery({ ...root, members: runtime.members });
    if (beforeDrain.canResumeQueued) {
      if (root.record.paused) root.monitor?.resetRunning?.();
      root.record.paused = false; root.record.pauseReason = null; root.record.pauseNotice = null;
    }
    root.record.recoveries ??= [];
    root.record.recoveries.push({ ...plan, at: Date.now(), ...(fingerprint ? { userConfirmed: true, fingerprint } : {}) });
    if (!root.record.paused && !root.record.userPaused) await runtime.drainQueuedCalls(root);
    const facts = inspectRecovery({ ...root, members: runtime.members });
    return { ...plan, paused: facts.paused, facts, verification: verifyScheduling(root, facts, beforeDrain) };
  }
}

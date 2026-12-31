import { SupervisionMonitor } from './supervision.js';
import { ModelWaits } from './model-waits.js';
import { ExecutionWaits } from './execution-waits.js';
import { RepeatedFailures } from './repeated-failures.js';
import { DEFAULT_LIMITS, moduleLimits } from '../module/spec.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';

const INTERNAL_APPROVAL_MS = 30 * 60_000;

/** Native call observation retains advisory budgets; never a token-based stop. */
export class ModuleMonitor {
  constructor(record, { batch = false } = {}) {
    this.batch = batch;
    this.dirty = new Set();
    this.record = record;
    record.supervision ??= {};
    this.monitors = new Map();
    this.modelWaits = new ModelWaits();
    this.executionWaits = new ExecutionWaits();
    this.stallChecks = new Map();
    this.repeatedFailures = new RepeatedFailures();
    for (const [ownerId, state] of Object.entries(record.supervision)) this.monitors.set(ownerId, new SupervisionMonitor({ rootId: record.rootId, bId: ownerId, state }));
  }
  forOwner(ownerId) {
    if (!this.monitors.has(ownerId)) this.monitors.set(ownerId, new SupervisionMonitor({ rootId: this.record.rootId, bId: ownerId }));
    return this.monitors.get(ownerId);
  }
  budgetFor(call) {
    const spec = this.record.moduleInstances?.find(item => item.id === call.instanceId)?.module;
    const { maxTokens, maxRequests, maxDurationMs } = spec ? moduleLimits(spec) : DEFAULT_LIMITS;
    return { maxTokens, maxRequests, maxDurationMs };
  }
  register(call, budget = this.budgetFor(call)) {
    const monitor = this.forOwner(call.ownerId);
    if (monitor.hasTask(call.id)) return;
    // A queued call registers at dequeue, before approval can set startedAt.
    monitor.registerTask({ taskId: call.id, budget, startedAt: call.startedAt ?? call.updatedAt ?? call.createdAt });
    this.changed(call.ownerId);
  }
  /** Prepare registrations against the latest owner snapshot, not a snapshot
   * taken before asynchronous validation. Publish only after all checks pass. */
  stageRegistrations(calls) {
    this.flush();
    const supervision = {};
    for (const { ownerId } of calls) {
      if (this.record.supervision[ownerId]) supervision[ownerId] = this.record.supervision[ownerId];
    }
    const staged = new ModuleMonitor({ rootId: this.record.rootId, supervision });
    for (const call of calls) staged.register(call, this.budgetFor(call));
    return () => {
      for (const [ownerId, monitor] of staged.monitors) {
        this.monitors.set(ownerId, monitor);
        this.record.supervision[ownerId] = supervision[ownerId];
      }
    };
  }
  observe(call, event) {
    const monitor = this.forOwner(call.ownerId);
    if (!monitor.hasTask(call.id)) return { incomplete: true, reason: 'No retained supervision statistics', automaticCancellation: false };
    if (monitor.taskState({ taskId: call.id }).stopped) return null;
    if (event.type === 'request') monitor.recordRequest({ taskId: call.id });
    if (event.type === 'tokens') monitor.recordTokens({ taskId: call.id, tokens: event.tokens });
    if (event.type === 'tool') monitor.recordToolCall({ taskId: call.id });
    if (event.type === 'failure') monitor.recordFailure({ taskId: call.id, reason: event.reason });
    if (event.type === 'success') monitor.recordSuccess({ taskId: call.id });
    const result = monitor.evaluate({ taskId: call.id, now: Date.now() });
    this.changed(call.ownerId);
    return result;
  }
  inspect(calls, instances, now = Date.now()) {
    const active = calls.filter(call => !CALL_TERMINAL.has(call.status) && call.status !== 'queued');
    // Explicit approvals and human decisions block the requester, not the
    // watchdog's independent overdue reminders to the owning Supervisor.
    const waiting = new Set();
    for (const request of this.record.requests ?? []) {
      if (request.status !== 'open' || !request.assignment?.callId) continue;
      const approval = ['plan-revision-budget', 'review-deadlock'].includes(request.type);
      const elapsed = now - request.createdAt;
      if (request.to === this.record.rootId || (approval && elapsed >= 0 && elapsed < INTERNAL_APPROVAL_MS)) waiting.add(request.assignment.callId);
    }
    for (const child of calls) if (child.parentCallId && !CALL_TERMINAL.has(child.status)) waiting.add(child.parentCallId);
    return active.map(call => {
      const monitor = this.monitors.get(call.ownerId);
      if (!monitor?.hasTask(call.id)) return { callId: call.id, incomplete: true, reason: 'No retained supervision statistics', automaticCancellation: false };
      const state = monitor.taskState({ taskId: call.id });
      // updatedAt is stamped on every status transition (including resume and
      // waiting-request → running). Keep the original startedAt for the timeline.
      const observedAt = Math.max(state.lastEvaluatedAt ?? state.startedAt, call.startedAt ?? 0, call.updatedAt ?? 0);
      const instance = instances.find(item => item.id === call.instanceId);
      const stallTimeoutMs = instance?.module ? moduleLimits(instance.module).stallTimeoutMs : 300000;
      const hostWait = this.modelWaits.inspect(call.id, now, stallTimeoutMs);
      return { callId: call.id, tokens: state.tokens, requests: state.requests, toolCalls: state.toolCalls, failures: state.failures,
        // Preserve old snapshots and counters without surfacing spend as a fault.
        advisory: { level: state.level === 'soft' ? 'ok' : state.level, estimatesAreHardLimits: false },
        ...(hostWait ? { hostWait } : {}),
        stall: !this.record.userPaused && !this.record.paused && !hostWait && !waiting.has(call.id) &&
          ['running', 'validating'].includes(call.status) && now - observedAt >= stallTimeoutMs &&
          !this.executionWaits.protected(call.id, now, stallTimeoutMs),
        lastObservedAt: observedAt, automaticCancellation: false };
    });
  }
  /** Only the serial watchdog advances confirmation. A refreshed observation,
   * waiting state, stop or restart cannot inherit an earlier suspicion. */
  watchdog(calls, instances, now = Date.now()) {
    const next = new Map();
    const rows = this.inspect(calls, instances, now);
    for (const row of rows) {
      if (!row.stall) continue;
      const prior = this.stallChecks.get(row.callId);
      const same = prior?.observedAt === row.lastObservedAt;
      if (same && now - prior.at >= 30_000) continue;
      next.set(row.callId, same ? prior : { at: now, observedAt: row.lastObservedAt });
      row.stall = false;
    }
    this.stallChecks = next;
    return rows;
  }
  stop(call, reason = 'Call ended') {
    this.modelWaits.stop(call.id);
    this.executionWaits.stop(call.id);
    this.stallChecks.delete(call.id);
    const monitor = this.forOwner(call.ownerId);
    if (!monitor.hasTask(call.id)) return;
    monitor.markStopped({ taskId: call.id, reason });
    this.changed(call.ownerId);
  }
  /** Refresh the observed timestamp after an explicit resume without inventing
   * a business event. The next stall window starts from the resume instant. */
  resetRunning() {
    for (const call of this.record.moduleCalls ?? []) if (call.status === 'running') this.resetStall(call);
  }
  resetStall(call) {
    this.stallChecks.delete(call.id);
    const monitor = this.forOwner(call.ownerId);
    if (!monitor.hasTask(call.id)) return;
    monitor.evaluate({ taskId: call.id, now: Date.now() });
    this.changed(call.ownerId);
  }
  changed(ownerId) {
    this.dirty.add(ownerId);
    if (!this.batch) this.flush();
  }
  // Only the live runtime batches telemetry. Each save still takes an exact,
  // synchronous snapshot before validation, including the pre-send commit.
  flush() {
    for (const id of this.dirty) this.record.supervision[id] = this.monitors.get(id).toJSON();
    this.dirty.clear();
  }
}

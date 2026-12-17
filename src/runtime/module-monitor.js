import { SupervisionMonitor } from './supervision.js';
import { moduleLimits } from '../module/spec.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';

/** Native call observation retains advisory budgets; never a token-based stop. */
export class ModuleMonitor {
  constructor(record) {
    this.record = record;
    record.supervision ??= {};
    this.monitors = new Map();
    for (const [ownerId, state] of Object.entries(record.supervision)) this.monitors.set(ownerId, new SupervisionMonitor({ rootId: record.rootId, bId: ownerId, state }));
  }
  forOwner(ownerId) {
    if (!this.monitors.has(ownerId)) this.monitors.set(ownerId, new SupervisionMonitor({ rootId: this.record.rootId, bId: ownerId }));
    return this.monitors.get(ownerId);
  }
  register(call, budget = { maxTokens: 500000, maxRequests: 100, maxDurationMs: 3600000 }) {
    const monitor = this.forOwner(call.ownerId);
    if (!monitor.listTasks().some(task => task.taskId === call.id)) monitor.registerTask({ taskId: call.id, budget, startedAt: call.createdAt });
    this.snapshot();
  }
  /** Prepare registrations against the latest owner snapshot, not a snapshot
   * taken before asynchronous validation. Publish only after all checks pass. */
  stageRegistrations(calls) {
    const supervision = {};
    for (const { ownerId } of calls) {
      if (this.record.supervision[ownerId]) supervision[ownerId] = this.record.supervision[ownerId];
    }
    const staged = new ModuleMonitor({ rootId: this.record.rootId, supervision });
    for (const call of calls) staged.register(call);
    return () => {
      for (const [ownerId, monitor] of staged.monitors) {
        this.monitors.set(ownerId, monitor);
        this.record.supervision[ownerId] = supervision[ownerId];
      }
    };
  }
  observe(call, event) {
    const monitor = this.forOwner(call.ownerId);
    const state = monitor.listTasks().find(task => task.taskId === call.id);
    if (!state) return { incomplete: true, reason: 'No retained supervision statistics', automaticCancellation: false };
    if (state.stopped) return null;
    if (event.type === 'request') monitor.recordRequest({ taskId: call.id });
    if (event.type === 'tokens') monitor.recordTokens({ taskId: call.id, tokens: event.tokens });
    if (event.type === 'tool') monitor.recordToolCall({ taskId: call.id });
    if (event.type === 'failure') monitor.recordFailure({ taskId: call.id, reason: event.reason });
    if (event.type === 'success') monitor.recordSuccess({ taskId: call.id });
    const result = monitor.evaluate({ taskId: call.id, now: Date.now() });
    this.snapshot();
    return result;
  }
  inspect(calls, instances, now = Date.now()) {
    const active = calls.filter(call => !CALL_TERMINAL.has(call.status) && call.status !== 'queued');
    return active.map(call => {
      const monitor = this.forOwner(call.ownerId), state = monitor.listTasks().find(task => task.taskId === call.id);
      if (!state) return { callId: call.id, incomplete: true, reason: 'No retained supervision statistics', automaticCancellation: false };
      const observedAt = state.lastEvaluatedAt ?? state.startedAt;
      const instance = instances.find(item => item.id === call.instanceId);
      const stallTimeoutMs = instance?.module ? moduleLimits(instance.module).stallTimeoutMs : 300000;
      return { callId: call.id, tokens: state.tokens, requests: state.requests, toolCalls: state.toolCalls, failures: state.failures,
        advisory: { level: state.level, estimatesAreHardLimits: false },
        stall: !['paused', 'waiting-request'].includes(call.status) && now - observedAt >= stallTimeoutMs,
        lastObservedAt: observedAt, automaticCancellation: false };
    });
  }
  stop(call, reason = 'Call ended') {
    const monitor = this.forOwner(call.ownerId);
    if (monitor.listTasks().some(task => task.taskId === call.id)) monitor.markStopped({ taskId: call.id, reason });
    this.snapshot();
  }
  /** Refresh the observed timestamp after an explicit resume without inventing
   * a business event. The next stall window starts from the resume instant. */
  resetStall(call) {
    const monitor = this.forOwner(call.ownerId);
    if (!monitor.listTasks().some(task => task.taskId === call.id)) return;
    monitor.evaluate({ taskId: call.id, now: Date.now() });
    this.snapshot();
  }
  snapshot() {
    for (const [ownerId, monitor] of this.monitors) this.record.supervision[ownerId] = monitor.toJSON();
  }
}

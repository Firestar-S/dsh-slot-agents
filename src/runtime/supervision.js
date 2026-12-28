import { createHash } from 'node:crypto';

// Pure supervision logic for one B supervisor. It observes only the tasks that B
// dispatched to its direct subordinates. There are no Host services, timers or
// ambient clocks: every time value is injected by the caller and every persisted
// value is strict JSON.
const fail = message => { throw new Error(message); };
const own = (value, key) => Object.hasOwn(value, key);
const RESERVED_IDS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf']);
const BUDGET_KEYS = ['maxTokens', 'maxRequests', 'maxDurationMs'];
// Estimates are advisory, not cancellation thresholds. The only upper bound is
// exact integer representation; the token allocation has a floor, never a cap.
const MIN_TOKEN_BUDGET = 500_000;
const DEFAULT_DURATION_MS = 3_600_000;
const LEGACY_BUDGET_LIMITS = { maxTokens: 2_000_000, maxRequests: 200, maxDurationMs: 3_600_000 };
const REMAINING_ALIASES = {
  maxTokens: 'maxTokens', tokens: 'maxTokens',
  maxRequests: 'maxRequests', requests: 'maxRequests',
  maxDurationMs: 'maxDurationMs', ms: 'maxDurationMs'
};
const LEVELS = ['ok', 'soft', 'hard'];
const MAX_ALERTS = 3;
// Used only to verify historical v1 event replays, never for live supervision.
const LEGACY_RED_LINE_MULTIPLIER = 4;
const LEGACY_RED_LINE_MIN_REQUESTS = 16;
const FAILURE_LIMIT = 3;
const REASON_LIMIT = 500;
const SNAPSHOT_VERSION = 3;
/** Only this many mutation events are kept; the rest are counted, not stored.
 * These are a debugging tail inside a hot record, not an audit log: the decision
 * log owns durable history. A large tail turns 100 tasks into hundreds of KB. */
const EVENT_TAIL_LIMIT = 8;
const SNAPSHOT_FIELDS = ['version', 'rootId', 'bId', 'events', 'eventCount', 'state', 'digest'];
const SNAPSHOT_FIELDS_V1 = ['version', 'rootId', 'bId', 'events', 'state', 'digest'];
const TASK_FIELDS = ['budget', 'startedAt', 'tokens', 'requests', 'toolCalls', 'failures', 'successes',
  'lastFailure', 'level', 'alerts', 'lastAlertLevel', 'stopped', 'stopReason', 'lastEvaluatedAt'];
const TASK_FIELDS_V3 = [...TASK_FIELDS, 'consecutiveFailures'];
const MUTATIONS = ['registerTask', 'recordTokens', 'recordRequest', 'recordToolCall', 'recordFailure',
  'recordSuccess', 'evaluate', 'markAlerted', 'markStopped', 'resumeTask'];

// Strict JSON helpers. Accessors and non-enumerable properties are rejected by
// descriptor inspection, never invoked.
const canonical = (value, ancestors = new Set()) => {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || ancestors.has(value)) return fail('Invalid JSON value or cycle');
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) fail('Nonplain JSON object');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some(key => typeof key !== 'string')) fail('JSON symbol key');
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!Object.hasOwn(descriptor, 'value') || (!descriptor.enumerable && !(array && key === 'length'))) fail('JSON accessor/nonenumerable property');
  }
  ancestors.add(value);
  try {
    if (array) {
      const length = descriptors.length.value;
      if (keys.length !== length + 1) fail('Sparse or decorated JSON array');
      const parts = [];
      for (let i = 0; i < length; i++) {
        if (!Object.hasOwn(descriptors, String(i))) fail('Sparse JSON array');
        parts.push(canonical(descriptors[i].value, ancestors));
      }
      return '[' + parts.join(',') + ']';
    }
    return '{' + keys.sort().map(key => JSON.stringify(key) + ':' + canonical(descriptors[key].value, ancestors)).join(',') + '}';
  } finally { ancestors.delete(value); }
};
const copy = value => JSON.parse(canonical(value));
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');

function readFields(value, required, optional, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`Invalid ${label}`);
  if (Object.getPrototypeOf(value) !== Object.prototype) fail(`Nonplain ${label}`);
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string')) fail(`${label} has symbol key`);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) fail(`${label} has accessor/nonenumerable property`);
  }
  const fields = {};
  for (const key of keys) {
    if (!required.includes(key) && !optional.includes(key)) fail(`Unknown ${label} field "${key}"`);
    fields[key] = descriptors[key].value;
  }
  for (const key of required) if (!Object.hasOwn(descriptors, key)) fail(`Missing ${label} field "${key}"`);
  return fields;
}

function requireText(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) fail(`${label} must be a non-empty string`);
  if (RESERVED_IDS.has(value)) fail(`${label} "${value}" is reserved`);
  return value;
}
function requireInteger(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${label} must be an integer between ${min} and ${max}`);
  return value;
}
function requireNonNegativeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${label} must be a non-negative integer`);
  return value;
}
function requireFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a finite number`);
  return value;
}
function boundedReason(value, label) {
  if (typeof value !== 'string') fail(`${label} must be a string`);
  return Array.from(value).slice(0, REASON_LIMIT).join('');
}
function addSafe(value, delta, label) {
  const next = value + delta;
  if (!Number.isSafeInteger(next)) fail(`${label} overflow`);
  return next;
}

/** Validate advisory estimates and return an effective token allocation.
 * Parent remaining is validated for caller compatibility, but it is an estimate,
 * not a hard resource quota: exhausted parent estimates cannot forbid useful work.
 */
export function normalizeBudget(budget, parentRemaining) {
  const normalized = readBudget(budget);
  normalized.maxTokens = Math.max(MIN_TOKEN_BUDGET, normalized.maxTokens);
  if (parentRemaining !== undefined) {
    const remaining = readFields(parentRemaining, [], Object.keys(REMAINING_ALIASES), 'parent budget');
    const limits = {};
    for (const key of Object.keys(remaining)) {
      const dimension = REMAINING_ALIASES[key];
      if (own(limits, dimension)) fail(`Ambiguous parent budget: "${key}" duplicates ${dimension}`);
      limits[dimension] = requireNonNegativeInteger(remaining[key], `parent ${key}`);
    }
    if (Object.keys(limits).length === 0) fail('Parent budget must include at least one dimension');
  }
  return normalized;
}

function readBudget(budget, legacy = false) {
  const fields = readFields(budget, ['maxTokens', 'maxRequests'], ['maxDurationMs'], 'budget');
  const normalized = {};
  for (const key of BUDGET_KEYS) {
    const value = key === 'maxDurationMs' && fields[key] === undefined ? DEFAULT_DURATION_MS : fields[key];
    normalized[key] = requireInteger(value, 1, legacy ? LEGACY_BUDGET_LIMITS[key] : Number.MAX_SAFE_INTEGER, key);
  }
  return normalized;
}

function validateTaskState(taskId, value, version) {
  const label = `task "${taskId}"`;
  const fields = readFields(value, version === SNAPSHOT_VERSION ? TASK_FIELDS_V3 : TASK_FIELDS, [], label);
  const budget = readBudget(fields.budget, version < SNAPSHOT_VERSION);
  if (version === SNAPSHOT_VERSION) {
    if (budget.maxTokens < MIN_TOKEN_BUDGET) fail(`Invalid ${label} effective token budget`);
    requireNonNegativeInteger(fields.consecutiveFailures, `${label} consecutiveFailures`);
    if (fields.consecutiveFailures > fields.failures) fail(`Invalid ${label} consecutiveFailures exceeds total failures`);
  }
  requireFinite(fields.startedAt, `${label} startedAt`);
  for (const key of ['tokens', 'requests', 'toolCalls', 'failures', 'successes']) requireNonNegativeInteger(fields[key], `${label} ${key}`);
  if (fields.lastFailure !== null && (typeof fields.lastFailure !== 'string' || Array.from(fields.lastFailure).length > REASON_LIMIT)) fail(`Invalid ${label} lastFailure`);
  if (fields.level !== null && !LEVELS.includes(fields.level)) fail(`Invalid ${label} level`);
  requireInteger(fields.alerts, 0, MAX_ALERTS, `${label} alerts`);
  if (fields.lastAlertLevel !== null && !LEVELS.includes(fields.lastAlertLevel)) fail(`Invalid ${label} lastAlertLevel`);
  if (typeof fields.stopped !== 'boolean') fail(`Invalid ${label} stopped`);
  if (fields.stopped) {
    if (typeof fields.stopReason !== 'string' || Array.from(fields.stopReason).length > REASON_LIMIT) fail(`Invalid ${label} stopReason`);
  } else if (fields.stopReason !== null) fail(`Invalid ${label} stopReason for a running task`);
  if (fields.lastEvaluatedAt !== null) requireFinite(fields.lastEvaluatedAt, `${label} lastEvaluatedAt`);
}

function validateSnapshot(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) fail('Invalid supervision snapshot');
  const hasVersion = own(data, 'version');
  const version = hasVersion ? data.version : undefined;
  if (![1, 2, SNAPSHOT_VERSION].includes(version)) fail(`Unsupported supervision snapshot version ${String(version)}`);
  const fields = version === 1 ? SNAPSHOT_FIELDS_V1 : SNAPSHOT_FIELDS;
  for (const key of Object.keys(data)) if (!fields.includes(key)) fail(`Unknown supervision snapshot field "${key}"`);
  for (const key of fields) if (!own(data, key)) fail(`Missing supervision snapshot field "${key}"`);
  if (version !== 1) {
    requireNonNegativeInteger(data.eventCount, 'snapshot eventCount');
    if (Array.isArray(data.events) && data.eventCount < data.events.length) fail('Supervision snapshot eventCount is smaller than its event tail');
  }
  requireText(data.rootId, 'snapshot rootId');
  requireText(data.bId, 'snapshot bId');
  if (!Array.isArray(data.events)) fail('Invalid supervision snapshot events');
  const state = data.state;
  if (state === null || typeof state !== 'object' || Array.isArray(state)) fail('Invalid supervision state');
  if (Object.keys(state).length !== 1 || !own(state, 'tasks')) fail('Invalid supervision state fields');
  const tasks = state.tasks;
  if (tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) fail('Invalid supervision task map');
  for (const taskId of Object.keys(tasks)) {
    requireText(taskId, 'task id');
    validateTaskState(taskId, tasks[taskId], version);
  }
}

function readSnapshot(input) {
  let data;
  if (typeof input === 'string') {
    try { data = JSON.parse(input); } catch { fail('Malformed supervision snapshot JSON'); }
  } else data = copy(input);
  validateSnapshot(data);
  return data;
}

// Reading a task is pure; evaluate() persists the observed level/time around it.
function evaluateLegacyTask(task) {
  const reasons = [];
  const consider = (code, used, limit) => {
    // 0.8 is compared as 4/5 so the soft boundary stays exact for integer counters.
    if (used * 5 >= limit * 4) reasons.push({ code, used, limit, ratio: used / limit });
  };
  consider('tokens', task.tokens, task.budget.maxTokens);
  consider('requests', task.requests, task.budget.maxRequests);
  // Budget is a soft estimate. Only the red line (or repeated failures) stops
  // the subtask. Input/system-prompt tokens are deliberately not counted by
  // the runtime; only output tokens are fed into `tokens`.
  const redLineTokens = Math.max(MIN_TOKEN_BUDGET, task.budget.maxTokens * LEGACY_RED_LINE_MULTIPLIER);
  const redLineRequests = Math.max(LEGACY_RED_LINE_MIN_REQUESTS, task.budget.maxRequests * LEGACY_RED_LINE_MULTIPLIER);
  if (task.tokens >= redLineTokens) reasons.push({ code: 'tokens-redline', used: task.tokens, limit: redLineTokens, ratio: task.tokens / redLineTokens });
  if (task.requests >= redLineRequests) reasons.push({ code: 'requests-redline', used: task.requests, limit: redLineRequests, ratio: task.requests / redLineRequests });
  const redLineHit = task.tokens >= redLineTokens || task.requests >= redLineRequests;
  consider('failures', task.failures, FAILURE_LIMIT);
  const level = task.failures >= FAILURE_LIMIT || redLineHit ? 'hard' : reasons.length > 0 ? 'soft' : 'ok';
  return { level, reasons, canResendSafely: task.toolCalls === 0 };
}

// Length is not evidence of a loop. Token/request estimates only yield advisory
// signals; wall-clock time is displayed, not judged. Only explicit consecutive
// failure observations can require intervention here (not automatic replay).
function evaluateTask(task) {
  const reasons = [];
  for (const [code, used, limit] of [
    ['tokens', task.tokens, task.budget.maxTokens],
    ['requests', task.requests, task.budget.maxRequests],
  ]) {
    if (BigInt(used) * 5n >= BigInt(limit) * 4n) reasons.push({ code, used, limit, ratio: used / limit });
  }
  if (task.consecutiveFailures >= FAILURE_LIMIT) reasons.push({ code: 'failures', used: task.consecutiveFailures,
    limit: FAILURE_LIMIT, ratio: task.consecutiveFailures / FAILURE_LIMIT });
  const level = task.consecutiveFailures >= FAILURE_LIMIT ? 'hard' : reasons.length ? 'soft' : 'ok';
  return { level, reasons, canResendSafely: task.toolCalls === 0 };
}

// v2 has only a bounded event tail. Never infer a current failure streak from a
// lifetime total: only retained explicit failures after a success are observable.
function observedFailureStreak(events, taskId) {
  let streak = 0;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index];
    if (event.args[0].taskId !== taskId) continue;
    if (event.method === 'recordSuccess' || event.method === 'registerTask') break;
    if (event.method === 'recordFailure') streak++;
  }
  return streak;
}

export class SupervisionMonitor {
  constructor(options) {
    const fields = readFields(options, ['rootId', 'bId'], ['state'], 'monitor options');
    this.rootId = requireText(fields.rootId, 'rootId');
    this.bId = requireText(fields.bId, 'bId');
    this._tasks = {};
    this._events = [];
    this._eventCount = 0;
    this._loading = false;
    this._legacyReplay = false;
    if (fields.state !== undefined) this._load(fields.state, this.rootId, this.bId);
  }
  _load(input, rootId, bId) {
    const data = readSnapshot(input);
    if (data.rootId !== rootId || data.bId !== bId) fail('Supervision snapshot identity does not match this monitor');
    const { digest, ...body } = data;
    if (typeof digest !== 'string' || digest !== hash(body)) fail('Supervision snapshot integrity failure');
    if (data.version === 1) {
      // v1 snapshots are event-sourced: replay them exactly before trimming, so a
      // pre-existing snapshot keeps verifying and its state stays authoritative.
      this._loading = true;
      this._legacyReplay = true;
      try {
        for (const event of data.events) {
          if (event === null || typeof event !== 'object' || Array.isArray(event)) fail('Invalid supervision snapshot event');
          if (Object.keys(event).length !== 2 || !own(event, 'method') || !own(event, 'args')) fail('Invalid supervision snapshot event shape');
          if (typeof event.method !== 'string' || !MUTATIONS.includes(event.method)) fail('Unknown supervision snapshot event');
          if (!Array.isArray(event.args) || event.args.length !== 1) fail('Invalid supervision snapshot event args');
          const args = event.args[0];
          if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('Invalid supervision snapshot event args');
          this[event.method](args);
        }
      } finally { this._loading = false; this._legacyReplay = false; }
      // Replay must reproduce the recorded state; the event log is compared
      // before trimming it down to the bounded tail.
      if (canonical({ tasks: this._tasks }) !== canonical(data.state)) fail('Supervision snapshot replay mismatch');
      if (canonical(this._events) !== canonical(data.events)) fail('Supervision snapshot event replay mismatch');
      this._eventCount = data.events.length;
      this._migrateLegacyTasks(data.events);
      this._events = this._events.slice(-EVENT_TAIL_LIMIT);
      return;
    }
    // v2/v3: state is authoritative and strictly validated; events are a bounded
    // diagnostic tail, so a long-lived monitor stops growing with history.
    // Integrity of the whole record is the enclosing runtime-state MAC; the
    // digest here is a corruption checksum, not a keyed signature.
    for (const event of data.events) {
      if (event === null || typeof event !== 'object' || Array.isArray(event)) fail('Invalid supervision snapshot event');
      if (Object.keys(event).length !== 2 || !own(event, 'method') || !own(event, 'args')) fail('Invalid supervision snapshot event shape');
      if (typeof event.method !== 'string' || !MUTATIONS.includes(event.method)) fail('Unknown supervision snapshot event');
      if (!Array.isArray(event.args) || event.args.length !== 1) fail('Invalid supervision snapshot event args');
      const args = event.args[0];
      if (args === null || typeof args !== 'object' || Array.isArray(args)) fail('Invalid supervision snapshot event args');
    }
    for (const [taskId, task] of Object.entries(data.state.tasks)) this._tasks[taskId] = copy(task);
    this._events = copy(data.events).slice(-EVENT_TAIL_LIMIT);
    this._eventCount = data.eventCount;
    if (data.version < SNAPSHOT_VERSION) this._migrateLegacyTasks(data.events);
  }
  _migrateLegacyTasks(events) {
    for (const [taskId, task] of Object.entries(this._tasks)) {
      task.budget = normalizeBudget(task.budget);
      task.consecutiveFailures = observedFailureStreak(events, taskId);
      if (task.consecutiveFailures > task.failures) fail('Supervision snapshot event failures exceed recorded total');
      // Preserve explicit stopped/disposition state: policy migration is never
      // authorization to resume work that was previously stopped.
      task.level = evaluateTask(task).level;
    }
  }
  _push(event) {
    this._eventCount += 1;
    this._events.push(event);
    if (!this._loading && this._events.length > EVENT_TAIL_LIMIT) {
      this._events.splice(0, this._events.length - EVENT_TAIL_LIMIT);
    }
  }
  _task(taskId) {
    const id = requireText(taskId, 'taskId');
    if (!own(this._tasks, id)) fail(`Unknown task "${id}"`);
    return this._tasks[id];
  }
  _commit(taskId, changes) { this._tasks[taskId] = { ...this._tasks[taskId], ...changes }; }
  registerTask(input) {
    const fields = readFields(input, ['taskId', 'budget', 'startedAt'], [], 'registerTask');
    const taskId = requireText(fields.taskId, 'taskId');
    if (own(this._tasks, taskId)) fail(`Task "${taskId}" is already registered`);
    const budget = this._legacyReplay ? readBudget(fields.budget, true) : normalizeBudget(fields.budget);
    const startedAt = requireFinite(fields.startedAt, 'startedAt');
    this._tasks[taskId] = { budget, startedAt, tokens: 0, requests: 0, toolCalls: 0, failures: 0, successes: 0,
      lastFailure: null, level: null, alerts: 0, lastAlertLevel: null, stopped: false, stopReason: null, lastEvaluatedAt: null,
      ...(!this._legacyReplay ? { consecutiveFailures: 0 } : {}) };
    this._push({ method: 'registerTask', args: [{ taskId, budget, startedAt }] });
  }
  recordTokens(input) {
    const fields = readFields(input, ['taskId', 'tokens'], [], 'recordTokens');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (task.stopped) fail(`Task "${taskId}" is stopped`);
    const tokens = requireNonNegativeInteger(fields.tokens, 'tokens');
    this._commit(taskId, { tokens: addSafe(task.tokens, tokens, 'tokens') });
    this._push({ method: 'recordTokens', args: [{ taskId, tokens }] });
  }
  recordRequest(input) {
    const fields = readFields(input, ['taskId'], [], 'recordRequest');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (task.stopped) fail(`Task "${taskId}" is stopped`);
    this._commit(taskId, { requests: addSafe(task.requests, 1, 'requests') });
    this._push({ method: 'recordRequest', args: [{ taskId }] });
  }
  recordToolCall(input) {
    const fields = readFields(input, ['taskId'], [], 'recordToolCall');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (task.stopped) fail(`Task "${taskId}" is stopped`);
    this._commit(taskId, { toolCalls: addSafe(task.toolCalls, 1, 'toolCalls') });
    this._push({ method: 'recordToolCall', args: [{ taskId }] });
  }
  recordFailure(input) {
    const fields = readFields(input, ['taskId', 'reason'], [], 'recordFailure');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (task.stopped) fail(`Task "${taskId}" is stopped`);
    const reason = boundedReason(fields.reason, 'reason');
    this._commit(taskId, { failures: addSafe(task.failures, 1, 'failures'), lastFailure: reason,
      ...(!this._legacyReplay ? { consecutiveFailures: addSafe(task.consecutiveFailures, 1, 'consecutiveFailures') } : {}) });
    this._push({ method: 'recordFailure', args: [{ taskId, reason }] });
  }
  recordSuccess(input) {
    const fields = readFields(input, ['taskId'], [], 'recordSuccess');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (task.stopped) fail(`Task "${taskId}" is stopped`);
    this._commit(taskId, { successes: addSafe(task.successes, 1, 'successes'),
      ...(!this._legacyReplay ? { consecutiveFailures: 0 } : {}) });
    this._push({ method: 'recordSuccess', args: [{ taskId }] });
  }
  evaluate(input) {
    const fields = readFields(input, ['taskId'], ['now'], 'evaluate');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    const now = fields.now;
    if (now !== undefined) requireFinite(now, 'now');
    const result = this._legacyReplay ? evaluateLegacyTask(task) : evaluateTask(task);
    this._commit(taskId, now === undefined ? { level: result.level } : { level: result.level, lastEvaluatedAt: now });
    this._push({ method: 'evaluate', args: [now === undefined ? { taskId } : { taskId, now }] });
    return { level: result.level, reasons: copy(result.reasons), canResendSafely: result.canResendSafely,
      alerts: task.alerts, escalateRequired: this._legacyReplay ? task.alerts >= MAX_ALERTS : result.level === 'hard' };
  }
  markAlerted(input) {
    const fields = readFields(input, ['taskId'], [], 'markAlerted');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    const alerts = Math.min(MAX_ALERTS, task.alerts + 1);
    this._commit(taskId, { alerts, lastAlertLevel: task.level });
    this._push({ method: 'markAlerted', args: [{ taskId }] });
    return this._legacyReplay ? alerts >= MAX_ALERTS : evaluateTask(task).level === 'hard';
  }
  markStopped(input) {
    const fields = readFields(input, ['taskId', 'reason'], [], 'markStopped');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (task.stopped) fail(`Task "${taskId}" is already stopped`);
    const reason = boundedReason(fields.reason, 'reason');
    this._commit(taskId, { stopped: true, stopReason: reason });
    this._push({ method: 'markStopped', args: [{ taskId, reason }] });
  }
  resumeTask(input) {
    const fields = readFields(input, ['taskId'], [], 'resumeTask');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    if (!task.stopped) fail(`Task "${taskId}" is not stopped`);
    this._commit(taskId, { stopped: false, stopReason: null });
    this._push({ method: 'resumeTask', args: [{ taskId }] });
  }
  canResendSafely(input) {
    const fields = readFields(input, ['taskId'], [], 'canResendSafely');
    const taskId = requireText(fields.taskId, 'taskId');
    return this._task(taskId).toolCalls === 0;
  }
  remaining(input) {
    const fields = readFields(input, ['taskId'], ['now'], 'remaining');
    const taskId = requireText(fields.taskId, 'taskId');
    const task = this._task(taskId);
    const now = fields.now;
    if (now !== undefined) requireFinite(now, 'now');
    const observed = now === undefined ? task.lastEvaluatedAt : now;
    const elapsed = observed === null ? 0 : Math.max(0, observed - task.startedAt);
    return { tokens: Math.max(0, task.budget.maxTokens - task.tokens),
      requests: Math.max(0, task.budget.maxRequests - task.requests),
      ms: Math.max(0, task.budget.maxDurationMs - elapsed) };
  }
  hasTask(taskId) { return own(this._tasks, taskId); }
  taskState(input) {
    const fields = readFields(input, ['taskId'], [], 'taskState');
    const taskId = requireText(fields.taskId, 'taskId');
    return { taskId, ...copy(this._task(taskId)) };
  }
  listTasks() {
    return Object.keys(this._tasks).map(taskId => ({ taskId, ...copy(this._tasks[taskId]) }));
  }
  toJSON() {
    const events = copy(this._events).slice(-EVENT_TAIL_LIMIT);
    const body = { version: SNAPSHOT_VERSION, rootId: this.rootId, bId: this.bId,
      events, eventCount: Math.max(this._eventCount, events.length), state: { tasks: copy(this._tasks) } };
    return { ...body, digest: hash(body) };
  }
  static fromJSON(input, options) {
    const data = readSnapshot(input);
    if (options !== undefined) {
      const fields = readFields(options, ['rootId', 'bId'], [], 'fromJSON options');
      if (fields.rootId !== data.rootId || fields.bId !== data.bId) fail('Supervision snapshot identity mismatch');
    }
    return new SupervisionMonitor({ rootId: data.rootId, bId: data.bId, state: data });
  }
}

/** Compact status view. Time uses the last injected evaluation timestamp, if any. */
export function estimateSummary(monitor) {
  if (!(monitor instanceof SupervisionMonitor)) fail('estimateSummary requires a SupervisionMonitor');
  return monitor.listTasks().map(task => {
    const observed = task.lastEvaluatedAt === null ? undefined : task.lastEvaluatedAt;
    const evaluation = evaluateTask(task, observed);
    const elapsed = observed === undefined ? 0 : Math.max(0, observed - task.startedAt);
    return { taskId: task.taskId, level: evaluation.level,
      used: { tokens: task.tokens, requests: task.requests, ms: elapsed },
      limit: { tokens: task.budget.maxTokens, requests: task.budget.maxRequests, ms: task.budget.maxDurationMs } };
  });
}

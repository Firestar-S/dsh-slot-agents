import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { normalizeBudget, SupervisionMonitor, estimateSummary } from '../../src/runtime/supervision.js';

const budget = (overrides = {}) => ({ maxTokens: 100, maxRequests: 10, maxDurationMs: 1000, ...overrides });
const monitor = () => new SupervisionMonitor({ rootId: 'root', bId: 'b' });
const register = (m, taskId, overrides = {}) => m.registerTask({ taskId, budget: budget(), startedAt: 1000, ...overrides });
const clone = value => JSON.parse(JSON.stringify(value));
const canonical = value => Array.isArray(value)
  ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const forge = (snapshot, mutate) => {
  const next = clone(snapshot);
  mutate(next);
  const { digest: _digest, ...body } = next;
  next.digest = digest(body);
  return next;
};

test('budget normalization floors tokens without artificial maxima or advisory parent caps', () => {
  const valid = budget();
  const effective = { ...valid, maxTokens: 500_000 };
  assert.deepEqual(normalizeBudget(valid), effective);
  assert.deepEqual(normalizeBudget(valid, { maxTokens: 0, maxRequests: 0, maxDurationMs: 0 }), effective);
  assert.deepEqual(normalizeBudget(valid, { tokens: 100, requests: 10, ms: 1000 }), effective);
  assert.deepEqual(normalizeBudget(budget({ maxTokens: 3_000_000, maxRequests: 1200, maxDurationMs: 7_200_000 })),
    { maxTokens: 3_000_000, maxRequests: 1200, maxDurationMs: 7_200_000 });
  assert.equal(normalizeBudget(budget({ maxTokens: 750_000 })).maxTokens, 750_000);
  assert.deepEqual(normalizeBudget(budget({ maxTokens: Number.MAX_SAFE_INTEGER, maxRequests: Number.MAX_SAFE_INTEGER,
    maxDurationMs: Number.MAX_SAFE_INTEGER })), { maxTokens: Number.MAX_SAFE_INTEGER, maxRequests: Number.MAX_SAFE_INTEGER,
    maxDurationMs: Number.MAX_SAFE_INTEGER });
  for (const [field, value] of [['maxTokens', 0], ['maxTokens', Number.MAX_SAFE_INTEGER + 1], ['maxRequests', 0], ['maxRequests', Infinity],
    ['maxDurationMs', 0], ['maxDurationMs', 3.5], ['maxTokens', 1.5], ['maxTokens', '100'], ['maxTokens', NaN]]) {
    assert.throws(() => normalizeBudget({ ...valid, [field]: value }), new RegExp(field));
  }
  assert.equal(normalizeBudget({ maxTokens: 100, maxRequests: 10 }).maxDurationMs, 3_600_000);
  assert.throws(() => normalizeBudget({ ...valid, extra: 1 }), /Unknown budget field "extra"/);
  assert.throws(() => normalizeBudget(null), /Invalid budget/);
  assert.deepEqual(normalizeBudget(valid, { maxTokens: 99 }), effective);
  assert.equal(normalizeBudget({ ...valid, maxRequests: 11 }, { requests: 10 }).maxRequests, 11);
  assert.throws(() => normalizeBudget(valid, { maxTokens: 100, tokens: 100 }), /Ambiguous parent budget/);
  assert.throws(() => normalizeBudget(valid, { tokens: -1 }), /parent tokens must be a non-negative integer/);
  assert.throws(() => normalizeBudget(valid, { other: 1 }), /Unknown parent budget field "other"/);
  assert.throws(() => normalizeBudget(valid, {}), /at least one dimension/);
  const source = budget();
  const normalized = normalizeBudget(source);
  source.maxTokens = 1;
  assert.equal(normalized.maxTokens, 500_000);
});

test('budget thresholds are inclusive at 0.8 and 1.0 but stay soft', () => {
  const m = monitor();
  register(m, 'tokens');
  m.recordTokens({ taskId: 'tokens', tokens: 399_999 });
  const ok = m.evaluate({ taskId: 'tokens' });
  assert.equal(ok.level, 'ok');
  assert.deepEqual(ok.reasons, []);
  m.recordTokens({ taskId: 'tokens', tokens: 1 });
  const soft = m.evaluate({ taskId: 'tokens' });
  assert.equal(soft.level, 'soft');
  assert.deepEqual(soft.reasons, [{ code: 'tokens', used: 400_000, limit: 500_000, ratio: 0.8 }]);
  m.recordTokens({ taskId: 'tokens', tokens: 100_000 });
  const over = m.evaluate({ taskId: 'tokens' });
  assert.equal(over.level, 'soft');
  assert.deepEqual(over.reasons, [{ code: 'tokens', used: 500_000, limit: 500_000, ratio: 1 }]);

  register(m, 'requests');
  for (let i = 0; i < 7; i++) m.recordRequest({ taskId: 'requests' });
  assert.equal(m.evaluate({ taskId: 'requests' }).level, 'ok');
  m.recordRequest({ taskId: 'requests' });
  assert.deepEqual(m.evaluate({ taskId: 'requests' }).reasons, [{ code: 'requests', used: 8, limit: 10, ratio: 0.8 }]);
  for (let i = 0; i < 2; i++) m.recordRequest({ taskId: 'requests' });
  assert.equal(m.evaluate({ taskId: 'requests' }).level, 'soft');

  register(m, 'time', { startedAt: 5_000 });
  assert.equal(m.evaluate({ taskId: 'time' }).level, 'ok');
  assert.equal(m.evaluate({ taskId: 'time', now: 5_800 }).level, 'ok');
  assert.equal(m.evaluate({ taskId: 'time', now: 6_000 }).level, 'ok', 'wall-clock time is advisory only');
  assert.deepEqual(m.evaluate({ taskId: 'time', now: 6_000 }).reasons, []);
});

test('tasks are attributed and limited independently', () => {
  const m = monitor();
  register(m, 'a', { budget: budget({ maxTokens: 10 }) });
  register(m, 'b', { budget: budget({ maxTokens: 200 }) });
  m.recordTokens({ taskId: 'a', tokens: 500_000 });
  m.recordToolCall({ taskId: 'a' });
  assert.equal(m.evaluate({ taskId: 'a' }).level, 'soft');
  const untouched = m.evaluate({ taskId: 'b' });
  assert.equal(untouched.level, 'ok');
  assert.deepEqual(untouched.reasons, []);
  assert.deepEqual(m.remaining({ taskId: 'b' }), { tokens: 500_000, requests: 10, ms: 1000 });
  assert.equal(m.canResendSafely({ taskId: 'a' }), false);
  assert.equal(m.canResendSafely({ taskId: 'b' }), true);
  assert.notDeepEqual(m.taskState({ taskId: 'a' }), m.taskState({ taskId: 'b' }));
});

test('resend is safe only before any tool call', () => {
  const m = monitor();
  register(m, 't');
  m.recordTokens({ taskId: 't', tokens: 5 });
  m.recordRequest({ taskId: 't' });
  m.recordFailure({ taskId: 't', reason: 'retryable' });
  assert.equal(m.canResendSafely({ taskId: 't' }), true);
  assert.equal(m.evaluate({ taskId: 't' }).canResendSafely, true);
  m.recordToolCall({ taskId: 't' });
  assert.equal(m.canResendSafely({ taskId: 't' }), false);
  assert.equal(m.evaluate({ taskId: 't' }).canResendSafely, false);
  assert.throws(() => m.canResendSafely({ taskId: 'missing' }), /Unknown task/);
  assert.throws(() => m.canResendSafely({}), /taskId/);
});

test('three failures are a hard escalation and reasons are bounded', () => {
  const m = monitor();
  register(m, 't');
  m.recordFailure({ taskId: 't', reason: 'one' });
  assert.equal(m.evaluate({ taskId: 't' }).level, 'ok');
  m.recordFailure({ taskId: 't', reason: 'two' });
  assert.equal(m.evaluate({ taskId: 't' }).level, 'ok');
  m.recordFailure({ taskId: 't', reason: 'x'.repeat(600) });
  const hard = m.evaluate({ taskId: 't' });
  assert.equal(hard.level, 'hard');
  assert.deepEqual(hard.reasons, [{ code: 'failures', used: 3, limit: 3, ratio: 1 }]);
  const state = m.taskState({ taskId: 't' });
  assert.equal(state.failures, 3);
  assert.equal(state.lastFailure, 'x'.repeat(500));
  assert.equal(Array.from(state.lastFailure).length, 500);
});

test('soft alert count is bounded without turning length into escalation', () => {
  const m = monitor();
  register(m, 't');
  m.recordTokens({ taskId: 't', tokens: 400_000 });
  const soft = m.evaluate({ taskId: 't' });
  assert.equal(soft.level, 'soft');
  assert.equal(soft.alerts, 0);
  assert.equal(soft.escalateRequired, false);
  assert.equal(m.markAlerted({ taskId: 't' }), false);
  assert.equal(m.markAlerted({ taskId: 't' }), false);
  assert.equal(m.markAlerted({ taskId: 't' }), false);
  assert.equal(m.markAlerted({ taskId: 't' }), false);
  const state = m.taskState({ taskId: 't' });
  assert.equal(state.alerts, 3);
  assert.equal(state.lastAlertLevel, 'soft');
  const after = m.evaluate({ taskId: 't' });
  assert.equal(after.alerts, 3);
  assert.equal(after.escalateRequired, false);
  for (let i = 0; i < 3; i++) m.recordFailure({ taskId: 't', reason: 'failed turn' });
  assert.equal(m.markAlerted({ taskId: 't' }), true);
  assert.equal(m.evaluate({ taskId: 't' }).escalateRequired, true);
  register(m, 'u');
  assert.equal(m.markAlerted({ taskId: 'u' }), false);
  assert.equal(m.taskState({ taskId: 'u' }).alerts, 1);
  assert.equal(m.taskState({ taskId: 'u' }).lastAlertLevel, null);
});

test('stopped tasks freeze accounting until resumed', () => {
  const m = monitor();
  register(m, 't');
  m.recordTokens({ taskId: 't', tokens: 10 });
  m.markStopped({ taskId: 't', reason: 'hard budget' });
  assert.equal(m.taskState({ taskId: 't' }).stopped, true);
  assert.equal(m.taskState({ taskId: 't' }).stopReason, 'hard budget');
  for (const call of [
    () => m.recordTokens({ taskId: 't', tokens: 1 }),
    () => m.recordRequest({ taskId: 't' }),
    () => m.recordToolCall({ taskId: 't' }),
    () => m.recordFailure({ taskId: 't', reason: 'late' }),
    () => m.recordSuccess({ taskId: 't' })
  ]) assert.throws(call, /stopped/);
  assert.throws(() => m.markStopped({ taskId: 't', reason: 'again' }), /already stopped/);
  assert.throws(() => m.resumeTask({ taskId: 'nope' }), /Unknown task/);
  m.resumeTask({ taskId: 't' });
  assert.equal(m.taskState({ taskId: 't' }).stopped, false);
  assert.equal(m.taskState({ taskId: 't' }).stopReason, null);
  m.recordSuccess({ taskId: 't' });
  assert.equal(m.taskState({ taskId: 't' }).successes, 1);
  assert.throws(() => m.resumeTask({ taskId: 't' }), /not stopped/);
  m.markStopped({ taskId: 't', reason: 'y'.repeat(600) });
  assert.equal(m.taskState({ taskId: 't' }).stopReason, 'y'.repeat(500));
  const view = m.taskState({ taskId: 't' });
  view.stopReason = 'mutated';
  assert.equal(m.taskState({ taskId: 't' }).stopReason, 'y'.repeat(500));
});

test('remaining uses only injected or previously observed time', () => {
  const m = monitor();
  register(m, 't', { startedAt: 0 });
  m.recordTokens({ taskId: 't', tokens: 30 });
  m.recordRequest({ taskId: 't' });
  m.recordRequest({ taskId: 't' });
  assert.deepEqual(m.remaining({ taskId: 't' }), { tokens: 499_970, requests: 8, ms: 1000 });
  m.evaluate({ taskId: 't', now: 400 });
  assert.deepEqual(m.remaining({ taskId: 't' }), { tokens: 499_970, requests: 8, ms: 600 });
  assert.deepEqual(m.remaining({ taskId: 't', now: 900 }), { tokens: 499_970, requests: 8, ms: 100 });
  assert.deepEqual(m.remaining({ taskId: 't', now: 5000 }), { tokens: 499_970, requests: 8, ms: 0 });
  assert.throws(() => m.evaluate({ taskId: 't', now: NaN }), /now must be a finite number/);
  assert.throws(() => m.remaining({ taskId: 't', now: Infinity }), /now must be a finite number/);
  assert.throws(() => m.remaining({ taskId: 'missing' }), /Unknown task/);
});

test('snapshots round-trip deterministically and detach every view', () => {
  const m = monitor();
  register(m, 'alpha', { budget: budget({ maxTokens: 50 }), startedAt: 100 });
  register(m, 'beta', { startedAt: 200 });
  m.recordTokens({ taskId: 'alpha', tokens: 40 });
  m.recordRequest({ taskId: 'alpha' });
  m.recordToolCall({ taskId: 'alpha' });
  m.recordFailure({ taskId: 'beta', reason: 'r'.repeat(600) });
  m.recordSuccess({ taskId: 'beta' });
  m.evaluate({ taskId: 'alpha', now: 500 });
  m.markAlerted({ taskId: 'alpha' });
  m.markStopped({ taskId: 'beta', reason: 'halt' });
  const snapshot = m.toJSON();
  const objectRestored = SupervisionMonitor.fromJSON(snapshot);
  assert.deepEqual(objectRestored.toJSON(), snapshot);
  const textRestored = SupervisionMonitor.fromJSON(JSON.stringify(snapshot));
  assert.deepEqual(textRestored.toJSON(), snapshot);
  assert.deepEqual(textRestored.listTasks(), m.listTasks());
  assert.deepEqual(m.listTasks().map(task => task.taskId), ['alpha', 'beta']);
  assert.deepEqual(textRestored.remaining({ taskId: 'alpha' }), m.remaining({ taskId: 'alpha' }));
  const hydrated = new SupervisionMonitor({ rootId: 'root', bId: 'b', state: snapshot });
  assert.deepEqual(hydrated.toJSON(), snapshot);
  assert.deepEqual(SupervisionMonitor.fromJSON(snapshot, { rootId: 'root', bId: 'b' }).toJSON(), snapshot);
  assert.throws(() => SupervisionMonitor.fromJSON(snapshot, { rootId: 'other', bId: 'b' }), /identity/);
  assert.throws(() => new SupervisionMonitor({ rootId: 'other', bId: 'b', state: snapshot }), /identity/);
  const view = objectRestored.taskState({ taskId: 'alpha' });
  view.budget.maxTokens = 1;
  view.tokens = 0;
  assert.equal(objectRestored.taskState({ taskId: 'alpha' }).budget.maxTokens, 500_000);
  objectRestored.listTasks()[0].budget.maxTokens = 2;
  assert.equal(objectRestored.taskState({ taskId: 'alpha' }).budget.maxTokens, 500_000);
  snapshot.state.tasks.alpha.tokens = 0;
  assert.equal(m.taskState({ taskId: 'alpha' }).tokens, 40);
});

test('estimateSummary reports compact per-task usage without mutating the monitor', () => {
  const m = monitor();
  register(m, 'a', { budget: budget({ maxTokens: 10 }) });
  register(m, 'b');
  register(m, 'c', { startedAt: 0 });
  m.recordTokens({ taskId: 'a', tokens: 400_000 });
  m.recordRequest({ taskId: 'b' });
  m.evaluate({ taskId: 'b', now: 1500 });
  m.evaluate({ taskId: 'c', now: 2000 });
  const before = m.toJSON();
  const summary = estimateSummary(m);
  assert.deepEqual(m.toJSON(), before);
  assert.deepEqual(summary, [
    { taskId: 'a', level: 'soft', used: { tokens: 400_000, requests: 0, ms: 0 },
      limit: { tokens: 500_000, requests: 10, ms: 1000 } },
    { taskId: 'b', level: 'ok', used: { tokens: 0, requests: 1, ms: 500 },
      limit: { tokens: 500_000, requests: 10, ms: 1000 } },
    { taskId: 'c', level: 'ok', used: { tokens: 0, requests: 0, ms: 2000 },
      limit: { tokens: 500_000, requests: 10, ms: 1000 } }
  ]);
  for (const row of summary) assert.deepEqual(Object.keys(row), ['taskId', 'level', 'used', 'limit']);
  assert.throws(() => estimateSummary({}), /SupervisionMonitor/);
});

test('snapshots keep a bounded event tail and preserve counters', () => {
  const m = monitor();
  register(m, 't');
  for (let index = 0; index < 300; index++) m.recordTokens({ taskId: 't', tokens: 1 });
  const snapshot = m.toJSON();
  assert.equal(snapshot.version, 3);
  assert.equal(snapshot.events.length, 8, 'only the diagnostic tail is stored');
  assert.equal(snapshot.eventCount, 301, 'the dropped events are counted, not stored');
  const reloaded = SupervisionMonitor.fromJSON(snapshot);
  assert.equal(reloaded.taskState({ taskId: 't' }).tokens, 300);
  assert.equal(JSON.stringify(reloaded.toJSON()).length, JSON.stringify(snapshot).length, 'size stays bounded');
  // A legacy v1 snapshot still loads through the exact replay path.
  const small = monitor();
  register(small, 'old');
  small.recordTokens({ taskId: 'old', tokens: 7 });
  const legacy = { ...clone(small.toJSON()), version: 1 };
  delete legacy.state.tasks.old.consecutiveFailures;
  delete legacy.eventCount;
  const { digest: _old, ...legacyBody } = legacy;
  legacy.digest = digest(legacyBody);
  const restored = SupervisionMonitor.fromJSON(legacy);
  assert.equal(restored.taskState({ taskId: 'old' }).tokens, 7);
  assert.equal(restored.toJSON().version, 3, 'loading upgrades the in-memory snapshot');
});

test('tampered, unknown-shaped and accessor state fails closed', () => {
  const m = monitor();
  register(m, 't');
  m.recordTokens({ taskId: 't', tokens: 10 });
  m.recordFailure({ taskId: 't', reason: 'boom' });
  m.evaluate({ taskId: 't', now: 1400 });
  const snapshot = m.toJSON();

  assert.throws(() => SupervisionMonitor.fromJSON({ ...snapshot, extra: 1 }), /Unknown supervision snapshot field/);
  assert.throws(() => SupervisionMonitor.fromJSON({ ...snapshot, version: 4 }), /version/);
  const noCount = clone(snapshot); delete noCount.eventCount;
  assert.throws(() => SupervisionMonitor.fromJSON(forge(noCount, () => {})), /eventCount/);
  assert.throws(() => SupervisionMonitor.fromJSON({ ...snapshot, digest: 'forged' }), /integrity/);
  assert.throws(() => SupervisionMonitor.fromJSON('not json'), /Malformed supervision snapshot JSON/);
  assert.throws(() => SupervisionMonitor.fromJSON({ ...snapshot, state: {} }), /state/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.extra = true; })), /Unknown task/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.tokens = -1; })), /non-negative integer/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.budget.maxTokens = 0; })), /between 1 and 9007199254740991/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.alerts = 4; })), /between 0 and 3/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.level = 'panic'; })), /level/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.stopReason = 'why'; })), /stopReason/);
  // v2 stores state directly, so a recalculated checksum is a corruption detector,
  // not a signature: the keyed boundary is the enclosing runtime-state MAC. What
  // must still fail closed is structural tampering (unknown fields, bad counters).
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.state.tasks.t.tokens = -3; })), /non-negative integer/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.events[0].method = 'dropTask'; })), /event/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(snapshot, s => { s.events[1].args = [{ taskId: 't' }, { taskId: 't' }]; })), /event args/);

  let calls = 0;
  const getter = clone(snapshot);
  Object.defineProperty(getter.state.tasks.t, 'tokens', { enumerable: true, get() { calls += 1; return 1; } });
  assert.throws(() => SupervisionMonitor.fromJSON(getter), /JSON accessor/);
  assert.equal(calls, 0);
});

test('constructor and mutation inputs reject getters and unknown fields without invoking them', () => {
  let calls = 0;
  const options = { rootId: 'root', bId: 'b' };
  Object.defineProperty(options, 'bId', { enumerable: true, get() { calls += 1; return 'b'; } });
  assert.throws(() => new SupervisionMonitor(options), /accessor/);
  assert.equal(calls, 0);

  const m = monitor();
  const task = { taskId: 't', startedAt: 0 };
  Object.defineProperty(task, 'budget', { enumerable: true, get() { calls += 1; return budget(); } });
  assert.throws(() => m.registerTask(task), /accessor/);
  assert.equal(calls, 0);
  assert.equal(m.listTasks().length, 0);

  register(m, 't');
  assert.throws(() => m.registerTask({ taskId: 't', budget: budget(), startedAt: 0 }), /already registered/);
  assert.throws(() => m.recordTokens({ taskId: 't', tokens: -1 }), /non-negative integer/);
  assert.throws(() => m.recordTokens({ taskId: 't', tokens: 1.5 }), /non-negative integer/);
  assert.throws(() => m.recordTokens({ taskId: 't', tokens: 1, extra: true }), /Unknown recordTokens field/);
  assert.throws(() => m.evaluate({ taskId: 't', surprise: 1 }), /Unknown evaluate field/);
  assert.throws(() => m.registerTask({ taskId: '__proto__', budget: budget(), startedAt: 0 }), /reserved/);
});

test('useful long work stays advisory even far beyond old token/request/time red lines', () => {
  for (const estimate of [3_000, 750_000, 3_000_000]) {
    const m = monitor();
    register(m, 'r', { budget: budget({ maxTokens: estimate, maxRequests: 2 }) });
    m.recordTokens({ taskId: 'r', tokens: 50_000_000 });
    for (let i = 0; i < 1000; i++) { m.recordRequest({ taskId: 'r' }); m.recordSuccess({ taskId: 'r' }); }
    for (let i = 0; i < 5; i++) {
      const result = m.evaluate({ taskId: 'r', now: 99_000_000 });
      assert.equal(result.level, 'soft');
      assert.equal(result.escalateRequired, false);
      assert.equal(m.markAlerted({ taskId: 'r' }), false);
      assert.ok(result.reasons.every(reason => !reason.code.includes('redline')));
    }
    assert.equal(m.taskState({ taskId: 'r' }).stopped, false);
    assert.equal(m.taskState({ taskId: 'r' }).budget.maxTokens, Math.max(500_000, estimate));
  }
});

// Historical fixtures deliberately use pre-migration state/events, not a new
// monitor cast to an old version: replay must verify old semantics first.
function legacySnapshot(version) {
  const events = [
    { method: 'registerTask', args: [{ taskId: 'old', budget: budget(), startedAt: 1000 }] },
    { method: 'recordTokens', args: [{ taskId: 'old', tokens: 500_000 }] },
    { method: 'recordFailure', args: [{ taskId: 'old', reason: 'one' }] },
    { method: 'recordFailure', args: [{ taskId: 'old', reason: 'two' }] },
    { method: 'recordSuccess', args: [{ taskId: 'old' }] },
    { method: 'recordFailure', args: [{ taskId: 'old', reason: 'three' }] },
    { method: 'evaluate', args: [{ taskId: 'old', now: 3000 }] },
    { method: 'markAlerted', args: [{ taskId: 'old' }] },
    { method: 'markAlerted', args: [{ taskId: 'old' }] },
    { method: 'markAlerted', args: [{ taskId: 'old' }] },
    { method: 'markStopped', args: [{ taskId: 'old', reason: 'legacy hard redline' }] },
  ];
  const body = { version, rootId: 'root', bId: 'b', events: version === 1 ? events : events.slice(-8),
    ...(version === 2 ? { eventCount: events.length } : {}), state: { tasks: { old: {
      budget: budget(), startedAt: 1000, tokens: 500_000, requests: 0, toolCalls: 0, failures: 3, successes: 1,
      lastFailure: 'three', level: 'hard', alerts: 3, lastAlertLevel: 'hard', stopped: true,
      stopReason: 'legacy hard redline', lastEvaluatedAt: 3000,
    } } } };
  return { ...body, digest: digest(body) };
}

test('v1 verifies exact historical replay and digest before migrating policy and state', () => {
  const legacy = legacySnapshot(1);
  const before = clone(legacy);
  const restored = SupervisionMonitor.fromJSON(legacy);
  assert.deepEqual(legacy, before, 'migration never rewrites the input snapshot');
  const state = restored.taskState({ taskId: 'old' });
  assert.equal(state.budget.maxTokens, 500_000);
  assert.equal(state.failures, 3);
  assert.equal(state.consecutiveFailures, 1, 'historical success breaks the migrated streak');
  assert.equal(state.level, 'soft');
  assert.equal(state.stopped, true, 'migration must not authorize resumption');
  assert.equal(state.stopReason, 'legacy hard redline');
  assert.equal(restored.toJSON().version, 3);
  assert.equal(restored.toJSON().eventCount, legacy.events.length);
  assert.equal(restored.toJSON().events.length, 8);
  assert.deepEqual(SupervisionMonitor.fromJSON(restored.toJSON()).toJSON(), restored.toJSON());
  assert.throws(() => SupervisionMonitor.fromJSON({ ...legacy, digest: 'bad' }), /integrity/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(legacy, s => { s.state.tasks.old.level = 'soft'; })), /replay mismatch/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(legacy, s => { s.state.tasks.old.failures = 2; })), /replay mismatch/);
});

test('v2 migration uses only observed failure tail and preserves stopped state', () => {
  const legacy = legacySnapshot(2);
  const restored = SupervisionMonitor.fromJSON(legacy);
  assert.equal(restored.taskState({ taskId: 'old' }).consecutiveFailures, 1);
  assert.equal(restored.taskState({ taskId: 'old' }).stopped, true);
  assert.equal(restored.toJSON().eventCount, legacy.eventCount);
  const missingHistory = forge(legacy, s => {
    s.events = [{ method: 'evaluate', args: [{ taskId: 'old', now: 3000 }] }];
  });
  const conservative = SupervisionMonitor.fromJSON(missingHistory);
  assert.equal(conservative.taskState({ taskId: 'old' }).consecutiveFailures, 0,
    'lifetime failures without ordering must not invent a current loop');
  assert.equal(conservative.taskState({ taskId: 'old' }).failures, 3);
  assert.equal(conservative.evaluate({ taskId: 'old' }).escalateRequired, false);
  assert.deepEqual(SupervisionMonitor.fromJSON(conservative.toJSON()).toJSON(), conservative.toJSON());
});

test('safe integer accounting remains exact at large estimates and rejects overflow atomically', () => {
  const m = monitor();
  register(m, 't', { budget: budget({ maxTokens: Number.MAX_SAFE_INTEGER, maxRequests: Number.MAX_SAFE_INTEGER }) });
  const threshold = Number((BigInt(Number.MAX_SAFE_INTEGER) * 4n + 4n) / 5n);
  m.recordTokens({ taskId: 't', tokens: threshold - 1 });
  assert.equal(m.evaluate({ taskId: 't' }).level, 'ok');
  m.recordTokens({ taskId: 't', tokens: 1 });
  assert.equal(m.evaluate({ taskId: 't' }).level, 'soft');
  m.recordTokens({ taskId: 't', tokens: Number.MAX_SAFE_INTEGER - threshold });
  const before = m.toJSON();
  assert.throws(() => m.recordTokens({ taskId: 't', tokens: 1 }), /overflow/);
  assert.deepEqual(m.toJSON(), before);
});

test('v3 failure streaks survive roundtrip and impossible streaks fail closed', () => {
  const m = monitor(); register(m, 't');
  m.recordFailure({ taskId: 't', reason: 'one' });
  m.recordSuccess({ taskId: 't' });
  m.recordFailure({ taskId: 't', reason: 'two' });
  const restored = SupervisionMonitor.fromJSON(m.toJSON());
  assert.equal(restored.taskState({ taskId: 't' }).consecutiveFailures, 1);
  restored.recordFailure({ taskId: 't', reason: 'three' });
  assert.notEqual(restored.evaluate({ taskId: 't' }).level, 'hard');
  restored.recordFailure({ taskId: 't', reason: 'four' });
  assert.equal(restored.evaluate({ taskId: 't' }).level, 'hard');
  assert.throws(() => SupervisionMonitor.fromJSON(forge(m.toJSON(), s => {
    s.state.tasks.t.consecutiveFailures = 3;
  })), /consecutiveFailures exceeds/);
  assert.throws(() => SupervisionMonitor.fromJSON(forge(m.toJSON(), s => {
    s.state.tasks.t.budget.maxTokens = 499_999;
  })), /effective token budget/);
});

test('successful work breaks a failure streak without erasing lifetime accounting', () => {
  const m = monitor();
  register(m, 't');
  for (let cycle = 0; cycle < 10; cycle++) {
    m.recordFailure({ taskId: 't', reason: 'one' });
    m.recordFailure({ taskId: 't', reason: 'two' });
    assert.notEqual(m.evaluate({ taskId: 't' }).level, 'hard');
    m.recordSuccess({ taskId: 't' });
    assert.equal(m.taskState({ taskId: 't' }).consecutiveFailures, 0);
  }
  assert.equal(m.taskState({ taskId: 't' }).failures, 20);
  for (let i = 0; i < 3; i++) m.recordFailure({ taskId: 't', reason: 'consecutive' });
  assert.equal(m.evaluate({ taskId: 't' }).level, 'hard');
  m.recordSuccess({ taskId: 't' });
  assert.equal(m.evaluate({ taskId: 't' }).level, 'ok');
  assert.equal(m.taskState({ taskId: 't' }).failures, 23);
});

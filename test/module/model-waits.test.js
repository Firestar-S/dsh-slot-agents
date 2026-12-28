import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleMonitor } from '../../src/runtime/module-monitor.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

const start = 1_000_000;
const member = () => ({ id: 'seat', rootId: 'root', busy: true, assignment: { callId: 'work' } });
const retry = (time = start, extra = {}) => ({ time, type: 'llm/retry', data: {
  turn: 7, step: 1, retry: 10, maxRetries: 10, retryId: 'series', delayMs: 556931.8908073189,
  failure: { message: 'private diagnostics' }, ...extra,
} });
const began = (time, retryId = 'series') => ({ type: 'llm/retry-started', time, data: { turn: 7, step: 1, retry: 10, retryId } });
function setup() {
  const record = { rootId: 'root' }, monitor = new ModuleMonitor(record), seat = member();
  const call = { id: 'work', ownerId: 'root', createdAt: start - 400_000, status: 'running' };
  monitor.register(call);
  const inspect = (now, source = monitor) => source.inspect([call], [], now)[0];
  const root = { monitor, registry: { callRecord: () => call } };
  let emit;
  ModuleRuntime.prototype.install.call({ ctx: { on(name, fn) { if (name === 'session/event') emit = fn; } },
    members: new Map([[seat.id, seat]]), roots: new Map(), root: () => root, background() {} });
  return { record, seat, monitor, call, inspect, send: event => emit({ id: seat.id }, event) };
}

test('committed retry/backoff and matching start protect only live work without counting as business progress', () => {
  const { inspect, send, record } = setup();
  const initial = structuredClone(record);
  send(retry());
  send(began(start + 100, 'unrelated'));
  const view = inspect(start + 500_000);
  assert.equal(view.stall, false);
  assert.equal(view.hostWait.nextRetryAt, start + 556932);
  assert.equal(view.hostWait.phase, 'model-backoff');
  assert.doesNotMatch(JSON.stringify(view), /private diagnostics/);
  assert.equal(inspect(start + 500_000, new ModuleMonitor(record)).stall, true, 'no stale lease after restart');
  send(began(start + 556932));
  assert.equal(inspect(start + 556933).hostWait.phase, 'model-retrying');
  assert.equal(inspect(start + 856932).stall, true);
  assert.deepEqual(record, initial);
  send({ type: 'assistant/message', data: { turn: 7, step: 1 } });
  assert.equal(inspect(Date.now()).hostWait, undefined);
  assert.equal(inspect(Date.now()).stall, false, 'response without usage still counts as activity');
});

test('malformed, duplicate and wrong-seat events cannot extend the grace window indefinitely', () => {
  const { send, inspect, seat } = setup();
  for (const delayMs of [-1, NaN, Infinity, '0']) send(retry(start, { delayMs }));
  send(began(start));
  assert.equal(inspect(start).stall, true);
  send(retry(start, { delayMs: 0 }));
  send(retry(start + 200_000));
  assert.equal(inspect(start + 300_000).stall, true);
  send(retry(start + 400_000, { retryId: 'policy-changed', delayMs: 9_999_999 }));
  assert.equal(inspect(start + 1_800_000).stall, true);
  seat.assignment = { callId: 'work' };
  assert.equal(inspect(start + 500_000).stall, true);
});

test('independent seats and lifecycle boundaries clear wait evidence without cross-call suppression', () => {
  const { send, inspect, monitor, call } = setup();
  const other = { ...member(), id: 'other' };
  monitor.modelWaits.observe(other, retry());
  send(retry());
  send({ type: 'turn/end' });
  assert.equal(inspect(start).hostWait.sessionId, 'other');
  other.busy = false;
  assert.equal(inspect(start).stall, true);
  for (const type of ['tool/call', 'step/start', 'step/end', 'turn/start']) {
    send(retry()); send({ type });
    assert.equal(inspect(Date.now()).hostWait, undefined);
  }
  send(retry()); monitor.stop(call);
  assert.equal(inspect(start).hostWait, undefined);
});

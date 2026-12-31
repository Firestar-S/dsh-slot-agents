import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleMonitor } from '../../src/runtime/module-monitor.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const start = 10_000_000;
const timeout = 180_000;
const cap = 30 * 60_000;

function fixture(t) {
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const record = { rootId: 'root', moduleInstances: [], moduleCalls: [], sessions: [], requests: [], interactions: [], deliveries: [], enabled: true };
  const registry = new ModuleInstances(record, { now: () => now });
  const instance = registry.instantiate({ ownerId: 'root', alias: 'team', module: createSupervisedModuleSpec() });
  const call = registry.callRecord(registry.beginCall(instance.id, 'root', { objective: 'run' }).id);
  const monitor = new ModuleMonitor(record);
  monitor.register(call);
  registry.transition(call.id, 'root', 'running');
  const root = { id: 'root', record, registry, monitor, agent: { status: 'running' }, coordinator: {} };
  const agent = { id: 'seat' }, member = { id: agent.id, row: { agent }, assignment: { callId: call.id }, busy: true, rootId: root.id,
    role: 'Supervisor', instanceId: instance.id, position: 'supervisor' };
  const events = new Map();
  const runtime = new ModuleRuntime({ on(name, listener) { events.set(name, listener); } }, { adapter: {} });
  runtime.roots.set(root.id, root); runtime.members.set(member.id, member);
  runtime.install(); runtime.save = async () => {}; runtime.groups.retireCompleted = async () => ({ retired: [] });
  const notices = [];
  runtime.send = (_root, _row, _sender, value) => notices.push(value);
  const event = (type, data = {}) => events.get('session/event')(agent, { type, time: now, data: { turn: 1, step: 1, ...data } });
  const stream = (frame, source = agent) => events.get('agent/assistant-stream')({ agent: source, frame: { attemptId: 'req', time: now, ...frame } });
  const inspect = () => monitor.inspect(record.moduleCalls, record.moduleInstances, now)[0];
  const tick = async () => (await runtime.tick(root.id)).paused;
  return { root, record, registry, instance, call, monitor, member, event, stream, inspect, tick, notices, runtime,
    advance: ms => { now += ms; } };
}

test('queue, validation, waiting-request and pause time are not execution silence, including after restore', t => {
  const { registry, record, monitor, instance, call, advance } = fixture(t);
  const next = registry.beginCall(instance.id, 'root', { objective: 'long FIFO wait' });
  advance(3_600_000);
  registry.transition(call.id, 'root', 'failed');
  monitor.register(registry.dequeueEligible(instance.id));
  const view = () => new ModuleMonitor(structuredClone(record)).inspect(record.moduleCalls, record.moduleInstances)[0];
  assert.equal(view().stall, false);
  advance(3_600_000);
  const running = registry.transition(next.id, 'root', 'running');
  assert.equal(view().lastObservedAt, running.startedAt);
  assert.equal(view().stall, false);
  for (const state of ['waiting-request', 'paused']) {
    registry.transition(next.id, 'root', state);
    advance(3_600_000);
    assert.equal(view().stall, false);
    const resumed = registry.transition(next.id, 'root', 'running');
    assert.equal(resumed.startedAt, running.startedAt);
    assert.equal(view().lastObservedAt, Date.now());
    advance(timeout - 1); assert.equal(view().stall, false);
    advance(1); assert.equal(view().stall, true);
  }
});

test('a busy flag is not evidence; only two watchdog observations can pause, never status reads', async t => {
  const { call, record, inspect, tick, notices, advance, event } = fixture(t);
  advance(timeout);
  const before = structuredClone(record);
  for (let i = 0; i < 50; i++) assert.equal(inspect().stall, true);
  assert.deepEqual(record, before);
  assert.deepEqual(await tick(), []);
  advance(29_999); assert.deepEqual(await tick(), []);
  event('step/start');
  advance(timeout); assert.deepEqual(await tick(), [], 'a changed observation starts a new confirmation');
  advance(30_000); assert.equal((await tick())[0].callId, call.id);
  assert.equal(call.status, 'paused');
  assert.equal(notices.length, 1);
  assert.equal(notices[0].purpose, 'call-stalled');
  assert.equal(call.stall.automaticCancellation, false);
});

test('active children and human decisions suppress stalls; a response and explicit root resume renew the baseline', async t => {
  const { record, monitor, call, root, member, inspect, runtime, advance, tick } = fixture(t);
  advance(timeout);
  record.moduleCalls.push({ parentCallId: call.id, id: 'child', status: 'queued' });
  assert.equal(inspect().stall, false); record.moduleCalls.pop();
  const request = { assignment: { callId: call.id }, status: 'open', to: 'root', createdAt: Date.now() };
  record.requests.push(request);
  advance(4 * timeout); assert.equal(inspect().stall, false);
  request.to = 'internal'; assert.equal(inspect().stall, true, 'no permanent internal exemption');
  request.type = 'plan-revision-budget'; assert.equal(inspect().stall, false, 'parent Supervisor approval');
  advance(cap); assert.equal(inspect().stall, true, 'a silent internal approver cannot wait forever');
  request.status = 'resolved';
  member.busy = false;
  runtime.enqueue(root, member, { callId: call.id, purpose: 'call' }, { requestId: 'approval', decision: 'approve' }, 'response');
  await runtime.flushQueuedDeliveries(root);
  assert.equal(record.deliveries.at(-1).state, 'sent');
  assert.equal(inspect().stall, false);
  advance(timeout); assert.deepEqual(await tick(), []);
  await runtime.setUserPaused(root, true);
  advance(4 * timeout); assert.equal(inspect().stall, false);
  await runtime.setUserPaused(root, false);
  assert.equal(inspect().lastObservedAt, Date.now());
  assert.equal(monitor.inspect([call], record.moduleInstances)[0].requests, 0);
  advance(timeout); assert.deepEqual(await tick(), []);
});

test('native tools are protected as a batch, and paired results refresh silence without fabricating tool usage', async t => {
  const { event, inspect, advance, tick, record, member } = fixture(t);
  event('step/start'); event('assistant/message');
  event('tool/call', { callId: 'one', name: 'read' }); event('tool/call', { callId: 'two', name: 'read' });
  const cold = new ModuleMonitor(structuredClone(record));
  advance(2 * timeout);
  assert.equal(cold.inspect(record.moduleCalls, record.moduleInstances)[0].stall, true, 'no restored live evidence');
  assert.deepEqual(await tick(), []);
  event('tool/result', { message: { toolCallId: 'one' } });
  const last = Date.now();
  advance(2 * timeout);
  event('tool/result', { message: { toolCallId: 'wrong' } });
  assert.equal(inspect().lastObservedAt, last);
  assert.equal(inspect().stall, false, 'second tool still running');
  event('tool/result', { message: { source: { callId: 'two' } } });
  assert.equal(inspect().lastObservedAt, Date.now());
  assert.equal(inspect().toolCalls, 0);
  assert.equal(inspect().requests, 1);
  advance(timeout); assert.equal(inspect().stall, true);
  event('tool/call', { callId: 'three', name: 'read' });
  member.assignment = { ...member.assignment };
  assert.equal(inspect().stall, true, 'no evidence shared between assignments');
});

test('a missing result cannot keep an apparently busy member alive forever', async t => {
  const { event, inspect, advance, tick } = fixture(t);
  event('step/start'); event('tool/call', { name: 'pwsh', callId: 'build' });
  advance(cap - 1); assert.equal(inspect().stall, false);
  event('tool/call', { name: 'pwsh', callId: 'build' });
  advance(1); assert.equal(inspect().stall, true);
  assert.deepEqual(await tick(), []); advance(30_000); assert.equal((await tick()).length, 1);
});

test('stream deltas bind to the exact live attempt, ignore duplicates and cannot extend the step ceiling', t => {
  const { stream, inspect, advance, event, record } = fixture(t);
  event('step/start');
  const before = structuredClone(record);
  stream({ type: 'start', step: 1, turn: 1 });
  const delta = { type: 'chunk', index: 0, chunk: { type: 'reasoning-delta', text: 'private' } };
  advance(timeout);
  stream(delta, { id: 'seat' }); stream({ ...delta, attemptId: 'wrong' });
  assert.equal(inspect().stall, true);
  stream(delta); assert.equal(inspect().stall, false);
  advance(timeout); stream(delta); assert.equal(inspect().stall, true);
  stream({ ...delta, index: 1, chunk: { type: 'tool-call-delta', argumentsDelta: 'private' } });
  assert.equal(inspect().stall, false);
  advance(cap - 2 * timeout);
  stream({ ...delta, index: 2 }); assert.equal(inspect().stall, true);
  assert.deepEqual(record, before, 'no per-chunk telemetry writes, counters or stream content');
});

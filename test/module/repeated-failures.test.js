import test from 'node:test';
import assert from 'node:assert/strict';
import { RepeatedFailures } from '../../src/runtime/repeated-failures.js';
import { ModuleMonitor } from '../../src/runtime/module-monitor.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { dashboardReadModel } from '../../src/dashboard/read-model.js';

const seat = () => ({ id: 'worker', rootId: 'root', busy: true, assignment: { callId: 'work' } });
function action(emit, step, { name = 'read', args = '{"path":"SECRET"}', text = 'SECRET error', isError = true,
  turn = 1, batch = false, mismatched = false } = {}) {
  const callId = `tool-${step}`;
  const call = { name, callId, arguments: args, step, turn };
  emit({ type: 'tool/call', data: call });
  if (batch) emit({ type: 'tool/call', data: { ...call, callId: 'parallel' } });
  emit({ type: 'tool/result', data: { step, turn, message: { isError, toolCallId: mismatched ? 'other' : callId,
    content: [{ type: 'text', text }] } } });
}

test('three consecutive identical failed cycles, including the longest supported period and rollover', () => {
  for (let p = 1; p <= 8; p++) {
    const monitor = new RepeatedFailures(), member = seat();
    for (let i = 0; i < 80; i++) {
      action(e => monitor.observe(member, e), i + 1, { args: String(i % p) });
      const expected = i + 1 < 3 * p ? undefined : { tool: 'read', period: p, repeats: 3 };
      assert.deepEqual(monitor.warning(member), expected);
    }
  }
});

test('successful exploration, changed outcomes, waiting, parallel, missing or oversized evidence never qualify', () => {
  for (const sample of [i => ({ args: String(i) }), i => ({ text: String(i) }), () => ({ isError: false }),
    () => ({ batch: true }), () => ({ mismatched: true }), () => ({ name: 'task_wait' }), () => ({ name: 'job_output' }),
    () => ({ name: 'inspect_call' }), () => ({ args: 'a'.repeat(2049) }), () => ({ text: 'b'.repeat(2049) })]) {
    const monitor = new RepeatedFailures(), member = seat();
    for (let i = 1; i <= 40; i++) {
      action(e => monitor.observe(member, e), i, sample(i));
      assert.equal(monitor.warning(member), undefined);
    }
  }
});

test('success, new work, retry, assignment or turn changes break the streak; peers never share evidence', () => {
  const monitor = new RepeatedFailures(), member = seat(), peer = seat();
  const emit = e => monitor.observe(member, e);
  for (const type of ['llm/retry', 'turn/end', 'user/message']) {
    for (let i = 1; i <= 3; i++) action(emit, i);
    assert.ok(monitor.warning(member));
    emit({ type });
    assert.equal(monitor.warning(member), undefined);
  }
  action(emit, 1); action(emit, 2); action(e => monitor.observe(peer, e), 3);
  assert.equal(monitor.warning(member), undefined);
  assert.equal(monitor.warning(peer), undefined);
  action(emit, 3, { isError: false }); action(emit, 4); action(emit, 5);
  assert.equal(monitor.warning(member), undefined);
  action(emit, 6, { turn: 2 });
  assert.equal(monitor.warning(member), undefined);
  action(emit, 7, { turn: 2 }); action(emit, 8, { turn: 2 });
  assert.ok(monitor.warning(member));
  member.assignment = { callId: 'other' };
  assert.equal(monitor.warning(member), undefined);
  action(emit, 9, { turn: 2 });
  assert.equal(monitor.warning(member), undefined);
});

test('committed events produce only a live dashboard hint, without waking, persisting or changing supervision', async () => {
  const member = seat(), agent = { id: member.id, status: 'running' };
  member.row = { agent };
  const call = { id: 'work', ownerId: 'root', status: 'running', createdAt: Date.now() };
  const record = { rootId: 'root', enabled: true, moduleCalls: [call], sessions: [{ id: member.id, role: 'Agent' }] };
  const monitor = new ModuleMonitor(record);
  monitor.register(call);
  const root = { id: 'root', record, monitor, registry: { callRecord: () => call } };
  let send;
  const ctx = { agents: new Map([[member.id, agent]]), on(key, fn) { if (key === 'session/event') send = e => fn(agent, e); } };
  const runtime = { ctx, members: new Map([[member.id, member]]), roots: new Map(), root: () => root,
    status: () => ({ enabled: true, calls: [call] }), background: () => assert.fail('unexpected wake') };
  ModuleRuntime.prototype.install.call(runtime);
  const before = structuredClone(record);
  const view = async () => (await dashboardReadModel(ctx, runtime, root)).sessions.find(s => s.id === member.id);
  for (let i = 1; i <= 3; i++) action(send, i);
  assert.deepEqual((await view()).repeatedFailure, { tool: 'read', period: 1, repeats: 3 });
  assert.doesNotMatch(JSON.stringify(await view()), /SECRET/);
  assert.equal(new ModuleMonitor(structuredClone(record)).repeatedFailures.warning(member), undefined);
  call.status = 'paused'; assert.equal((await view()).repeatedFailure, undefined);
  call.status = 'running'; action(send, 4, { isError: false });
  assert.equal((await view()).repeatedFailure, undefined);
  assert.deepEqual(record, before);
});

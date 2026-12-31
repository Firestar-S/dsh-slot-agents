import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

// Exercise the real session listener, authorization, schemas, serial wrapper
// and counters. Stub dispatch so an identical probe can fail in different ways.
function fixture() {
  let onEvent;
  const runtime = new ModuleRuntime({ on(key, fn) { if (key === 'session/event') onEvent = fn; } }, { adapter: {} });
  const agent = { id: 'root' };
  const member = { id: agent.id, role: 'Coordinator', row: { agent } };
  const root = { id: agent.id, coordinator: member, record: { enabled: true, deliveries: [] }, context: { observe() {} }, monitor: {} };
  runtime.roots.set(root.id, root);
  runtime.install();
  runtime.background = () => {};
  runtime.save = async () => {};
  const emit = (type, data, id = agent.id) => onEvent({ id }, { type, data });
  const tools = new Map(runtime.toolsFor(root, member).map(tool => [tool.name, tool]));
  const run = (name, args) => tools.get(name).execute(args, { agent });
  const probe = (callId = 'bad') => run('inspect_call', { callId });
  runtime.executeTool = async (_root, _member, _name, args) => {
    if (args.callId === 'valid') return { ok: true };
    throw new Error('probe failed');
  };
  return { runtime, member, emit, run, probe };
}

test('real turn/start resets only its own Coordinator or role, not every step or another session', async () => {
  const { runtime, member, emit, probe } = fixture();
  const peer = { id: 'peer', rootId: 'root', turnToolCalls: 30, turnToolNames: ['clerk_search'], turnFailure: { count: 5 } };
  runtime.members.set(peer.id, peer);
  for (let turn = 1; turn <= 6; turn++) {
    emit('turn/start', { turn });
    assert.equal(member.turnToolCalls, 0);
    assert.equal(member.turnFailure, null);
    assert.deepEqual(member.turnToolNames, []);
    if (turn === 1) await probe('valid');
    await assert.rejects(probe(), /probe failed/);
    assert.equal(member.turnFailure.count, 1);
    if (turn < 6) emit('turn/end', { turn });
  }
  assert.equal(peer.turnToolCalls, 30);
  for (let step = 2; step <= 5; step++) {
    emit('step/start', { turn: 6, step });
    await assert.rejects(probe(), /probe failed/);
  }
  emit('turn/start', { turn: 1 }, peer.id);
  assert.equal(peer.turnToolCalls, 0);
  assert.equal(peer.turnFailure, null);
  assert.deepEqual(peer.turnToolNames, []);
  await assert.rejects(probe(), /TOOL_DISABLED/);
  emit('turn/end', { turn: 6 });
  emit('turn/start', { turn: 7 });
  await assert.rejects(probe(), /probe failed/);
});

test('guard considers the full error, normalized parameters and tool, never a lifetime total', async () => {
  const { runtime, member, run } = fixture();
  let code = 'first', message = 'private diagnostic'.repeat(60);
  runtime.executeTool = async () => { throw Object.assign(new Error(message), { code }); };
  const args = { instanceId: 'secret target', readOnly: true };
  const call = () => run('preview_capabilities', args);
  for (let i = 0; i < 4; i++) await assert.rejects(call(), /private diagnostic/);
  code = 'second';
  for (let i = 0; i < 4; i++) await assert.rejects(call(), /private diagnostic/);
  message += ' other';
  for (let i = 0; i < 5; i++) await assert.rejects(call(), /private diagnostic/);
  assert.doesNotMatch(JSON.stringify(member.turnFailure), /private diagnostic|secret target/);
  await assert.rejects(run('preview_capabilities', { readOnly: true, instanceId: args.instanceId }), /TOOL_DISABLED/);
  assert.equal(member.turnToolCalls, 13);
  await assert.rejects(run('preview_capabilities', { ...args, readOnly: false }), /private diagnostic/);
  await assert.rejects(call(), /private diagnostic/);
  assert.equal(member.turnFailure.count, 1);
});

test('success and intervening native operations break failure streaks; recovery remains usable', async () => {
  const { member, emit, run, probe } = fixture();
  for (let i = 0; i < 5; i++) await assert.rejects(probe(), /probe failed/);
  await assert.rejects(probe(), /TOOL_DISABLED/);
  await probe('valid');
  assert.equal(member.turnFailure, null);
  for (let i = 0; i < 5; i++) await assert.rejects(probe(), /probe failed/);
  emit('tool/call', { name: 'ask_user_question' });
  await assert.rejects(probe(), /probe failed/);
  for (const [name, args] of [['inspect_recovery', {}], ['recover_root', { decision: 'resume-queued', reason: 'resume' }],
    ['resolve_request', { requestId: 'r', decision: 'grant' }], ['resume_call', { callId: 'c' }]]) {
    for (let i = 0; i < 6; i++) await assert.rejects(run(name, args), /probe failed/);
    assert.equal(member.turnFailure, null);
  }
});

test('failed handoffs and help remain available while the normal total tool budget still applies', async () => {
  const { runtime } = fixture();
  const root = runtime.root('root');
  const agent = { id: 'clerk' };
  const clerk = { id: agent.id, role: 'Clerk', position: '__clerk', busy: true, row: { agent }, assignment: { purpose: 'query' } };
  root.plan = { positions: {} };
  const tools = new Map(runtime.toolsFor(root, clerk).map(tool => [tool.name, tool]));
  const run = (name, args) => tools.get(name).execute(args, { agent });
  clerk.turnToolCalls = 30;
  for (const [name, args] of [['submit_clerk_report', { status: 'incomplete', summary: 'missing' }],
    ['submit_request', { reason: 'need help' }]]) {
    for (let i = 0; i < 6; i++) await assert.rejects(run(name, args), /probe failed/);
    assert.equal(clerk.turnFailure, null);
  }
  await assert.rejects(run('clerk_task_read', { taskId: 't' }), /TURN_TOOL_BUDGET/);
  assert.equal(clerk.turnToolCalls, 42);
});

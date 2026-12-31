import assert from 'node:assert/strict';
import test from 'node:test';
import { TaskContext } from '../../src/runtime/task-context.js';
import { refreshWorkingSet, withRecall } from '../../src/runtime/working-set.js';
import { conversation, drain } from '../support/conversation.js';
import { shortId } from '../../src/dashboard/overview.js';

const input = (value, kind = 'user') => ({ role: 'user', source: { kind }, content: [{ type: 'text', text: value }] });
const decision = text => ({ kind: 'enter', startsRequestSeries: true, messages: [input(text)] });
function fixture() {
  const record = { enabled: true, moduleCalls: [], moduleInstances: [], requests: [], deliveries: [] };
  const events = [], context = new TaskContext(record, { events: () => events });
  const root = { context, record, agent: { session: {} } };
  let n = 0;
  function emit(type, data) {
    const event = { seq: events.length, type, time: 1000 + n, data }; events.push(event); context.observe(event);
  }
  function turn(value, reply = '收到', beforeEnd) {
    emit('turn/start', { turn: ++n });
    emit('user/message', { ...input(value), id: `input-${n}` });
    beforeEnd?.();
    emit('assistant/message', { message: { content: [{ type: 'text', text: reply }] } });
    emit('turn/end', { turn: n, reason: { kind: 'completed' } });
    return context.task(context.current()[0]);
  }
  return { root, context, events, emit, turn, refresh: options => refreshWorkingSet(root, { now: 2000, ...options }) };
}

test('legacy work cools by real user distance, pressure and time, never accepts or alters ownership', async () => {
  const h = fixture();
  const a = h.turn('处理 src/blue.js'), b = h.turn('再改 src/blue.js');
  const call = { id: 'call-1', instanceId: 'i', status: 'succeeded', acceptance: 'pending', result: { summary: '修复完成', artifacts: ['out/blue.zip'] } };
  h.root.record.moduleCalls.push(call); a.callIds.push(call.id);
  await h.refresh(); assert.equal(a.topicId, b.topicId); assert.equal(a.memory, 'hot');
  assert.notEqual(shortId(a.id), shortId(b.id));
  for (let n = 0; n < 12; n++) {
    h.emit('turn/start', { turn: n + 3 }); h.emit('user/message', input('内部回执', 'agent-message')); h.emit('turn/end', {});
  }
  await h.refresh(); assert.equal(a.memory, 'hot');
  h.turn('另外一件事'); h.turn('今天的计划'); await h.refresh(); assert.equal(a.memory, 'warm');
  await h.refresh({ pressure: true }); assert.equal(a.memory, 'cold'); assert.equal(b.memory, 'hot');
  await h.refresh({ now: 86402000 }); assert.equal(b.memory, 'cold');
  assert.equal(a.state, 'active'); assert.equal(call.acceptance, 'pending'); assert.deepEqual(b.callIds, []);
  const hit = withRecall(h.root, decision('上次 out/blue.zip 还有问题'));
  assert.match(hit.messages[0].content[0].text, /修复完成/); assert.equal(hit.startsRequestSeries, true);
  assert.equal(hit.messages[0].source.kind, 'slot-agents-recall'); assert.equal(hit.messages.length, 2);
  assert.equal(withRecall(h.root, hit), hit);
  assert.equal(a.memory, 'cold');
  h.turn('请继续', '新回复', () => h.context.select(a.id)); await h.refresh();
  assert.equal(a.memory, 'hot'); assert.equal(a.summary.title, '处理 src/blue.js'); assert.match(a.summary.outputs, /新回复/);
});

test('cold pruning never loses a mixed live turn or an unmatched tool, and archival hints are never routing inputs', async () => {
  const h = fixture(), a = h.turn('项目 Alpha 的说明'), b = h.turn('其他');
  b.pinned = true;
  h.turn('混合机密', '混合回复', () => { h.context.select(a.id); h.context.select(b.id); });
  await h.refresh({ now: 90000000 });
  const plan = h.context.planCold({}, [a], h.events);
  assert.deepEqual(plan.seqs, [1, 2]); assert.doesNotMatch(JSON.stringify([a.summary, b.summary]), /混合/);
  assert.equal(b.memory, 'hot'); assert.equal(a.memory, 'cold');
  h.events[2].data.message.content.push({ type: 'tool-call', id: 'orphan' });
  assert.throws(() => h.context.planCold({}, [a], h.events), /closure/);
  a.state = 'archived';
  const hint = withRecall(h.root, decision(a.id));
  assert.match(hint.messages[0].content[0].text, /archived/);
  h.emit('turn/start', { turn: 4 });
  for (const message of hint.messages) h.emit('user/message', message);
  h.emit('turn/end', {}); await h.refresh();
  assert.equal(h.context.active().length, 2); assert.equal(h.context.history().length, 1);
  assert.equal(h.context.state.tasks.at(-1).summary.title, a.id);
  assert.equal(withRecall(h.root, { kind: 'enter', messages: [input(a.id, 'agent-message')] }).messages.length, 1);
  assert.equal(withRecall(fixture().root, decision(a.id)).messages.length, 1);
});

test('pending, abnormal, paused, unfinished and unresolved work stays visible', async () => {
  for (const change of [
    (task, r) => r.notifications = [{ callId: 'c', state: 'pending' }],
    (task, r) => r.requests.push({ status: 'open', assignment: { callId: 'c' } }),
    (task, r) => r.deliveries.push({ state: 'sent', callId: 'c' }),
    (task, r) => r.queries = [{ status: 'searching', taskIds: [task.id] }],
    task => task.control = { pausedAt: 1 }, task => task.pinned = true,
    ...['failed', 'indeterminate', 'running', 'queued'].map(status => (_, r) => r.moduleCalls[0].status = status),
    (_, r) => r.moduleCalls.push({ id: 'child', parentCallId: 'c', status: 'running' }),
  ]) {
    const h = fixture(), task = h.turn('校验'); task.callIds = ['c'];
    h.root.record.moduleCalls.push({ id: 'c', status: 'succeeded', acceptance: 'pending' });
    change(task, h.root.record); await h.refresh({ now: 90000000 });
    assert.equal(task.memory, 'hot');
  }
});

test('Host turn/end → saved cold metadata → pre-step recall → safe open-step pruning → pin, split, merge, resume', async t => {
  const { runtime, root, agent, fire, emit, invoke } = await conversation(t, { seed: false });
  const log = [], surface = [];
  Object.assign(agent.session, { id: 'root', readEvents: async (from, to) => log.slice(from, to), append(type, data, intent) {
    const event = { seq: log.length, type, data, ...intent, time: Date.now() }; log.push(event);
    if (intent?.surfaceOp?.op === 'replace') {
      const start = surface.findIndex(x => x.seq === intent.surfaceOp.startSeq);
      const end = surface.findIndex(x => x.seq === intent.surfaceOp.endSeq);
      assert.ok(start >= 0 && end >= start); surface.splice(start, end - start + 1, event);
    } else if (type.endsWith('/message')) surface.push(event);
    fire('session/event', agent.session, event); return event;
  } });
  const send = agent.session.append;
  runtime.ctx.sessionQuery = { readSurface: () => ({ events: [...surface] }) };
  for (let n = 1; n <= 11; n++) {
    send('turn/start', { turn: n });
    send('user/message', { ...input(n <= 2 ? '查看 tools/alpha.ps1' : `其余工作 ${n}`), id: `m-${n}` }, { surfaceOp: 'append' });
    send('assistant/message', { message: { content: [{ type: 'text', text: `answer-${n}` }] } });
    send('turn/end', { turn: n, reason: { kind: 'completed' } });
  }
  await drain(runtime);
  const [a, b] = root.context.state.tasks;
  assert.equal(root.store.record.taskContext.tasks[0].memory, 'cold');
  assert.equal((await invoke('Coordinator', 'list_active_tasks')).tasks.length, 10);
  runtime.ctx.on('agent/pre-step', () => decision('请继续检查 tools/alpha.ps1'));
  const next = await emit('agent/pre-step', { agent });
  assert.equal(next.messages.length, 2); assert.match(next.messages[0].content[0].text, /answer-1/);
  send('turn/start', { turn: 12 });
  assert.equal((await runtime.flushArchivedTaskContext('root', { turn: 12, step: 1 })).cleaned, 1);
  assert.equal((await runtime.flushArchivedTaskContext('root', { turn: 12, step: 2 })).cleaned, 0);
  assert.doesNotMatch(JSON.stringify(surface), /answer-1"/); assert.match(JSON.stringify(surface), /answer-2/);
  assert.match(JSON.stringify(log), /answer-1"/);
  const update = args => runtime.setTaskPreference('root', { taskId: a.id, ...args }, agent);
  await assert.rejects(runtime.setTaskPreference('root', { taskId: a.id, pinned: true }, {}), /live Coordinator/);
  await assert.rejects(update({ topicId: 'foreign' }), /Unknown/);
  await update({ pinned: true }); assert.equal(a.memory, 'hot'); assert.equal(a.pinned, true);
  await update({ topicId: a.id }); assert.notEqual(a.topicId, b.topicId);
  await update({ topicId: b.id }); assert.equal(a.topicId, b.topicId);
  const save = runtime.save; runtime.save = () => { throw new Error('store failed'); };
  await assert.rejects(update({ pinned: false }), /store failed/); runtime.save = save;
  assert.equal(a.pinned, true);
  for (const message of next.messages) send('user/message', message);
  root.context.select(a.id); assert.equal(root.context.state.tasks.length, 11);
  send('turn/end', { turn: 12 }); await drain(runtime);
  assert.equal(a.coldClearedAt, undefined); assert.equal(a.state, 'active');
});

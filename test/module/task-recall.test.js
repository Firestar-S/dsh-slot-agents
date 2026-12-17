import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskSummary } from '../../src/runtime/task-archive.js';
import { TaskContext } from '../../src/runtime/task-context.js';
import { conversation, runReviewedCall } from '../support/conversation.js';

test('buildTaskSummary captures deterministic archive metadata', () => {
  const root = {
    record: {
      moduleCalls: [{ id: 'call-1', objective: '校验全部数据文件', result: { summary: '全部通过' } }],
      moduleInstances: [{ id: 'inst-1', alias: 'sum-team', moduleRef: { id: 'sum-check', revision: 1, hash: 'a'.repeat(64) } }],
    },
  };
  const task = { id: 'task-group-1', callIds: ['call-1'], instanceIds: ['inst-1'],
    control: { pausedAt: 7, pauseReason: 'hold', pausedBy: 'root', cancelledAt: 8, cancelReason: 'stop', cancelledBy: 'root' },
    lifecycle: [{ action: 'paused', at: 7, actor: 'root' }, { action: 'cancelled', at: 8, actor: 'root' }] };
  const nodes = [
    { seq: 1, type: 'user/message', data: { message: { content: [{ type: 'text', text: '帮我校验这些文件' }] } } },
    { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '已校验' }] } } },
  ];
  const summary = buildTaskSummary(root, task, { seqs: [1, 2] }, nodes, 123);
  assert.equal(summary.title, '帮我校验这些文件');
  assert.equal(summary.objective, '校验全部数据文件');
  assert.deepEqual(summary.tags, ['sum-team']);
  assert.equal(summary.outputs, '全部通过');
  assert.equal(summary.archivedAt, 123);
  assert.equal(summary.provenance, 'archive-time');
  assert.deepEqual(summary.control, task.control); assert.deepEqual(summary.lifecycle, task.lifecycle);
});

test('Clerk searches archived task summaries and reads the task record without session search', async t => {
  const c = await conversation(t);
  c.root.context.state.tasks.push({
    id: 'task-group-archived', state: 'archived', createdAt: 1, archivedAt: 2,
    callIds: [], instanceIds: [],
    summary: { title: '校验任务', objective: '检查文件', tags: ['sum-check'], outputs: '全部通过',
      instanceAliases: ['sum-team'], moduleRefs: [], callIds: [], instanceIds: [], archivedAt: 2, provenance: 'archive-time' },
  });
  const query = await c.invoke('Coordinator', 'query_clerk', { scope: 'tasks', query: '校验' });
  assert.ok(query.queryId);
  const clerk = [...c.runtime.members.values()].find(member => member.role === 'Clerk');
  assert.ok(clerk);
  const tool = name => clerk.row.options.tools.find(item => item.name === name);
  const call = (name, args) => tool(name).execute(args, { agent: clerk.row.agent, signal: new AbortController().signal, concludeTurn() {} });
  const search = await call('clerk_task_search', { query: '校验' });
  assert.equal(search.kind, 'tasks');
  assert.equal(search.cards.length, 1);
  assert.equal(search.cards[0].taskId, 'task-group-archived');
  const read = await call('clerk_task_read', { taskId: 'task-group-archived' });
  assert.equal(read.task.id, 'task-group-archived');
  assert.equal(read.task.summary.title, '校验任务');
  assert.deepEqual(read.coverage.missing, []);
  const report = await call('submit_clerk_report', {
    status: 'found', summary: '找到归档任务', sources: [{ kind: 'task', id: 'task-group-archived' }],
  });
  assert.equal(report.status, 'found');
  const relay = c.followups('clerk-result').at(-1);
  assert.equal(relay.result.status, 'found');
  assert.equal(relay.result.summary, '找到归档任务', 'the Coordinator receives the authored finding, not a placeholder');
  assert.equal(c.root.record.queries.find(item => item.id === query.queryId).status, 'completed');
});

test('legacy archived tasks without summaries are preserved, not pruned', () => {
  const record = { taskContext: {
    version: 1,
    tasks: [
      { id: 'old', state: 'archived' },
      { id: 'kept', state: 'archived', summary: { title: 'kept' } },
      { id: 'active', state: 'active' },
    ],
    turns: [{ taskIds: ['old', 'active'], seqs: [1] }],
    messages: { message: ['old'] },
    pending: ['old', 'active'],
    pendingSeqs: [3, 4],
    pendingMessages: ['message', 'other'],
  } };
  new TaskContext(record);
  assert.deepEqual(record.taskContext.tasks.map(task => task.id), ['old', 'kept', 'active']);
  assert.deepEqual(record.taskContext.turns[0].taskIds, ['old', 'active']);
  assert.deepEqual(record.taskContext.messages, { message: ['old'] });
  assert.deepEqual(record.taskContext.pending, ['old', 'active']);
  assert.equal(record.legacyTasksPruned, undefined);
});

test('Clerk task recall exposes terminal call outputs for detailed archived conclusions', async t => {
  const c = await conversation(t);
  const module = await c.library.latest('modules', 'validate-with-loaded-skill');
  const skill = await c.library.latest('skills', 'sum-check');
  const created = await c.invoke('Coordinator', 'instantiate_module', {
    module: { id: module.id, revision: module.revision, hash: module.hash }, alias: 'archive-detail-team',
    bindings: { validationSkill: { id: skill.id, revision: skill.revision, hash: skill.hash } },
  });
  await c.invoke('Provisioner', 'fulfill_provision');
  const files = [{ path: 'a.txt', verdict: 'pass' }, { path: 'b.txt', verdict: 'fail', errorCode: 'FAIL_SUM' }];
  const finished = await runReviewedCall(c, {
    instanceId: created.instanceId, objective: 'archive detail test', inputs: { target: 'archive detail' },
    worker: async () => ({ files, errors: [{ code: 'FAIL_SUM', message: 'mismatch', line: 2 }],
      evidence: { mode: 'sum', lineCount: 2, sum32: '0x0', actual: '0x0', expected: '0x0', readOnly: true }, verdict: 'fail' }),
  });
  const callId = finished.call.callId;
  c.root.context.state.tasks.push({
    id: 'task-group-detailed', state: 'archived', createdAt: 1, archivedAt: 2, callIds: [callId], instanceIds: [],
    summary: { title: '校验全部文件', objective: '逐个文件校验', tags: [], outputs: '总体 fail',
      instanceAliases: [], moduleRefs: [], callIds: [callId], instanceIds: [], archivedAt: 2, provenance: 'archive-time' },
  });
  await c.invoke('Coordinator', 'query_clerk', { scope: 'tasks', query: '校验' });
  const clerk = [...c.runtime.members.values()].find(member => member.role === 'Clerk');
  const tool = name => clerk.row.options.tools.find(item => item.name === name);
  const call = (name, args) => tool(name).execute(args, { agent: clerk.row.agent, signal: new AbortController().signal, concludeTurn() {} });
  const search = await call('clerk_task_search', { query: '校验' });
  assert.equal(search.cards.length, 1);
  const read = await call('clerk_task_read', { taskId: 'task-group-detailed' });
  assert.deepEqual(read.calls[0].result.outputs.files.value, files,
    'per-file verdicts survive in the archived call the Clerk can read');
  assert.equal(read.coverage.complete, true);
});

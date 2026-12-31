import test from 'node:test';
import assert from 'node:assert/strict';
import { readTaskReports } from '../../src/dashboard/task-reports.js';
import { readAttributedTaskHistory } from '../../src/dashboard/task-history.js';

const fixture = (turns = [{ id: 1, taskIds: ['a'], seqs: [1, 2], ended: true, endedAt: 30 }]) => ({ id: 'root', agent: { session: { header: { cwd: '/workspace' } } }, context: { state: { tasks: [{ id: 'a' }, { id: 'b' }], turns } } });
const message = (seq, type, text, kind = 'user', extras = {}) => ({ seq, type, time: seq * 10, data: { message: { source: { kind, secret: 'SOURCE_SECRET' }, content: [{ type: 'text', text }], secret: 'MESSAGE_SECRET', ...extras }, secret: 'DATA_SECRET' } });
const host = events => {
  const reads = [];
  return { reads, async readEvent(args) { reads.push(args); return { session: { id: args.sessionId, cwd: '/workspace' }, target: events.find(event => event.seq === args.seq), before: [{ secret: 'NEIGHBOR_SECRET' }], after: [{ secret: 'NEIGHBOR_SECRET' }] }; } };
};
const deepFreeze = value => { if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(deepFreeze); } return value; };

test('single-task recorded turn exposes only trigger/reply whitelist with exact Host reads and no mutation', async () => {
  const root = deepFreeze(fixture()), before = JSON.stringify(root);
  const events = deepFreeze([message(1, 'user/message', 'request'), message(2, 'assistant/message', 'recorded reply', 'model')]);
  const query = host(events);
  query.search = () => { throw new Error('must not search'); };
  const result = await readTaskReports(query, root, 'a');
  assert.deepEqual(query.reads, [1, 2].map(seq => ({ sessionId: 'root', seq, before: 0, after: 0 })));
  assert.equal(JSON.stringify(root), before);
  assert.equal(result.taskId, 'a'); assert.equal(result.totalTurns, 1); assert.equal(result.nextOffset, null);
  assert.equal(result.coverage.complete, true);
  const report = result.reports[0];
  assert.equal(report.label, 'recorded-turn'); assert.equal(report.ended, true); assert.equal(report.endedAt, 30);
  assert.deepEqual(report.triggers, [{ seq: 1, type: 'user/message', sourceKind: 'user', text: 'request', time: 10 }]);
  assert.deepEqual(report.replies, [{ seq: 2, type: 'assistant/message', sourceKind: 'model', text: 'recorded reply', time: 20 }]);
  assert.equal(report.toolsAfterLastReply, false); assert.equal(report.toolSeen, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET|final.answer/);
});

test('automatic recall is not a user trigger or task-attributed dialogue', async () => {
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3], ended: true }]);
  const query = host([message(1, 'user/message', 'continue'), message(2, 'user/message', 'private prior task', 'slot-agents-recall'),
    message(3, 'assistant/message', 'reply', 'model')]);
  const result = await readTaskReports(query, root, 'a', { maxCharactersPerEvent: 10 });
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(result.reports[0].triggers.map(item => item.text), ['continue']);
  const history = await readAttributedTaskHistory(query, root, 'a');
  assert.deepEqual(history.events.map(item => item.text), ['continue', 'reply']);
});

test('mixed turns excluded; turn-based pagination retains multiple replies without guessed pairing', async () => {
  const root = fixture([
    { id: 1, taskIds: ['a'], seqs: [3, 1, 2, 2], ended: true },
    { id: 2, taskIds: ['a', 'b'], seqs: [4], ended: true },
    { id: 3, taskIds: ['b'], seqs: [5], ended: true },
    { id: 4, taskIds: ['a'], seqs: [6], ended: true },
  ]);
  const query = host([message(1, 'user/message', 'relay report', 'agent-message'), message(2, 'assistant/message', 'first'), message(3, 'assistant/message', 'second'), message(6, 'user/message', 'next', 'slot-agents')]);
  const first = await readTaskReports(query, root, 'a', { limit: 1 });
  assert.equal(first.totalTurns, 2); assert.equal(first.nextOffset, 1); assert.equal(first.offset, 0);
  assert.deepEqual(first.gaps.map(gap => [gap.index, gap.turnId, gap.reason]), [[1, 2, 'MIXED_TASK_TURN_EXCLUDED']]);
  assert.equal(first.reports[0].index, 0);
  assert.equal(first.reports[0].triggers[0].sourceKind, 'agent-message');
  assert.deepEqual(first.reports[0].replies.map(item => item.text), ['first', 'second']);
  assert.deepEqual(query.reads.map(item => item.seq), [1, 2, 3]);
  assert.equal(first.coverage.complete, false);
  assert.ok(first.errors.some(error => error.code === 'MIXED_TASK_TURN_EXCLUDED' && error.turnId === 2));
  const next = await readTaskReports(query, root, 'a', { offset: first.nextOffset, limit: 1 });
  assert.equal(next.reports[0].turnId, 4); assert.equal(next.nextOffset, null);
  assert.equal(next.reports[0].triggers[0].sourceKind, 'slot-agents');
});

test('latest reads the last page by eligible turn and reports original turn indexes', async () => {
  const root = fixture([
    { id: 1, taskIds: ['a'], seqs: [1], ended: true },
    { id: 2, taskIds: ['a', 'b'], seqs: [2], ended: true },
    { id: 3, taskIds: ['a'], seqs: [3], ended: true },
    { id: 4, taskIds: ['a'], seqs: [4], ended: true },
  ]);
  const query = host([message(1, 'user/message', 'one'), message(3, 'user/message', 'three'), message(4, 'user/message', 'four')]);
  const latest = await readTaskReports(query, root, 'a', { latest: true, limit: 1 });
  assert.equal(latest.offset, 2); assert.equal(latest.totalTurns, 3); assert.equal(latest.nextOffset, null);
  assert.equal(latest.reports.length, 1); assert.equal(latest.reports[0].turnId, 4); assert.equal(latest.reports[0].index, 3);
  assert.deepEqual(latest.gaps.map(gap => gap.turnId), [2]);
  assert.equal(latest.coverage.complete, false, 'mixed gaps keep attribution incomplete');
  const page = await readTaskReports(query, root, 'a', { latest: true, limit: 2 });
  assert.equal(page.offset, 1); assert.deepEqual(page.reports.map(report => report.turnId), [3, 4]);
  await assert.rejects(readTaskReports(query, root, 'a', { latest: 'yes' }), /报告分页参数无效/);
});

test('tool events and assistant tool calls only mark toolSeen and tail state, never expose tool payloads', async () => {
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3, 4, 5], ended: true }]);
  const query = host([
    message(1, 'user/message', 'trigger'),
    message(2, 'assistant/message', 'first reply'),
    { seq: 3, type: 'tool/result', data: { content: [{ type: 'text', text: 'TOOL_SECRET' }] } },
    message(4, 'assistant/message', 'last reply'),
    message(5, 'assistant/message', '', 'model', { content: [{ type: 'tool-call', name: 'TOOL_SECRET', input: { password: 'TOOL_SECRET' } }] }),
  ]);
  const result = await readTaskReports(query, root, 'a');
  assert.equal(result.reports[0].toolSeen, true);
  assert.equal(result.reports[0].toolsAfterLastReply, true);
  assert.equal(result.reports[0].replies.length, 2);
  assert.doesNotMatch(JSON.stringify(result), /TOOL_SECRET/);
  const earlierOnly = await readTaskReports(host([message(1, 'user/message', 'trigger'), { seq: 2, type: 'tool/result' }, message(3, 'assistant/message', 'reply')]), fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3], ended: true }]), 'a');
  assert.equal(earlierOnly.reports[0].toolsAfterLastReply, false);
});

test('missing events, open turns and missing associations remain explicitly incomplete', async () => {
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3], ended: false }, { id: 2, taskIds: ['a'], seqs: [], ended: true }]);
  const result = await readTaskReports(host([message(1, 'user/message', 'trigger'), message(2, 'assistant/message', 'reply')]), root, 'a');
  assert.equal(result.coverage.complete, false);
  assert.equal(result.reports[0].toolsAfterLastReply, null);
  assert.ok(result.errors.some(error => error.code === 'EVENT_MISSING' && error.seq === 3));
  assert.ok(result.errors.some(error => error.code === 'TURN_NOT_ENDED'));
  assert.ok(result.errors.some(error => error.code === 'NO_EXACT_EVENT_ASSOCIATIONS'));
});

test('text and event budgets truncate explicitly and never read past per-turn budget', async () => {
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3], ended: true }]);
  const query = host([message(1, 'user/message', 'abcdefgh'), message(2, 'assistant/message', 'reply'), { seq: 3, type: 'tool/result' }]);
  const result = await readTaskReports(query, root, 'a', { maxEventsPerTurn: 2, maxCharactersPerEvent: 4 });
  assert.equal(result.reports[0].triggers[0].text, 'abcd');
  assert.equal(result.reports[0].replies[0].text, 'repl');
  assert.equal(result.reports[0].toolsAfterLastReply, null);
  assert.deepEqual(query.reads.map(item => item.seq), [1, 2]);
  assert.ok(result.errors.some(error => error.code === 'EVENT_BUDGET_EXCEEDED'));
  assert.ok(result.errors.some(error => error.code === 'EVENT_TEXT_TRUNCATED' && error.seq === 1));
  assert.equal(result.coverage.complete, false);
});

for (const mismatch of ['cwd', 'root', 'seq']) test(`Host ${mismatch} mismatch rejects untrusted content`, async () => {
  const query = { async readEvent({ seq }) { return { session: { id: mismatch === 'root' ? 'other' : 'root', cwd: mismatch === 'cwd' ? '/other' : '/workspace' }, target: message(mismatch === 'seq' ? seq + 10 : seq, 'user/message', 'FOREIGN_SECRET') }; } };
  const result = await readTaskReports(query, fixture(), 'a');
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.reports[0].triggers, []);
  assert.doesNotMatch(JSON.stringify(result), /FOREIGN_SECRET/);
  assert.ok(result.errors.some(error => error.code === (mismatch === 'cwd' ? 'HISTORY_CWD_MISMATCH' : 'HISTORY_IDENTITY_MISMATCH')));
});

test('absent query and unknown cwd fail closed; unknown root/task and invalid options reject', async () => {
  const result = await readTaskReports(undefined, fixture(), 'a');
  assert.equal(result.reports.length, 1); assert.equal(result.coverage.complete, false);
  assert.ok(result.errors.some(error => error.code === 'HOST_HISTORY_UNAVAILABLE'));
  const root = fixture(); delete root.agent;
  const query = host([]);
  const unavailable = await readTaskReports(query, root, 'a');
  assert.equal(query.reads.length, 0); assert.ok(unavailable.errors.some(error => error.code === 'ROOT_CWD_UNAVAILABLE'));
  await assert.rejects(readTaskReports(query, null, 'a'), /找不到根会话/);
  await assert.rejects(readTaskReports(query, fixture(), 'unknown'), /此根会话中没有该用户任务/);
  await assert.rejects(readTaskReports(query, fixture(), 'a', { limit: 0 }), /报告分页参数无效/);
  await assert.rejects(readTaskReports(query, fixture(), 'a', { offset: -1 }), /报告分页参数无效/);
  await assert.rejects(readTaskReports(query, fixture(), 'a', { maxEventsPerTurn: 0 }), /报告读取限额无效/);
});

test('no exact turns is incomplete; read failures do not expose exception details', async () => {
  const empty = await readTaskReports(host([]), fixture([]), 'a');
  assert.equal(empty.totalTurns, 0); assert.equal(empty.coverage.complete, false);
  assert.ok(empty.errors.some(error => error.code === 'NO_EXACT_TURN_ASSOCIATIONS'));
  const failed = await readTaskReports({ async readEvent() { throw new Error('EXCEPTION_SECRET'); } }, fixture(), 'a');
  assert.equal(failed.coverage.complete, false);
  assert.ok(failed.errors.some(error => error.code === 'HISTORY_READ_FAILED'));
  assert.doesNotMatch(JSON.stringify(failed), /EXCEPTION_SECRET/);
});

test('character budget counts Unicode code points without splitting emoji, across text blocks', async () => {
  const event = message(1, 'user/message', '', 'user', { content: [{ type: 'text', text: '😀a' }, { type: 'text', text: '🚀b' }] });
  const result = await readTaskReports(host([event]), fixture([{ id: 1, taskIds: ['a'], seqs: [1], ended: true }]), 'a', { maxCharactersPerEvent: 4 });
  assert.equal(result.reports[0].triggers[0].text, '😀a\n🚀');
  assert.equal(result.coverage.complete, false);
  assert.ok(result.errors.some(error => error.code === 'EVENT_TEXT_TRUNCATED'));
});

test('only user/message triggers and assistant/message replies; absent source remains unknown', async () => {
  const noSource = message(1, 'user/message', 'unknown origin'); delete noSource.data.message.source;
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3, 4], ended: true }]);
  const result = await readTaskReports(host([noSource, message(2, 'developer/message', 'DEVELOPER_SECRET'), message(3, 'system/message', 'SYSTEM_SECRET'), message(4, 'assistant/message', 'reply')]), root, 'a');
  assert.equal(result.reports[0].triggers[0].sourceKind, 'unknown');
  assert.equal(result.reports[0].triggers.length, 1); assert.equal(result.reports[0].replies.length, 1);
  assert.doesNotMatch(JSON.stringify(result), /DEVELOPER_SECRET|SYSTEM_SECRET/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readAttributedTaskHistory } from '../../src/dashboard/task-history.js';
const fixture = () => ({ id: 'root', agent: { session: { header: { cwd: '/workspace' } } }, context: { state: { tasks: [{ id: 'a' }, { id: 'b' }], turns: [{ id: 1, taskIds: ['a'], seqs: [1, 2] }, { id: 2, taskIds: ['a', 'b'], seqs: [3] }] } } });
test('exact user task history excludes mixed task turns and never performs a search or writes', async () => {
  const root = fixture(), before = JSON.stringify(root), reads = [];
  const query = { async readEvent({ sessionId, seq }) { reads.push(seq); return { session: { id: sessionId, cwd: '/workspace' }, target: { seq, type: seq === 1 ? 'user/message' : 'assistant/message', time: 100, data: { content: [{ type: 'text', text: seq === 1 ? 'Original request' : 'Observed reply' }] } } }; } };
  const result = await readAttributedTaskHistory(query, root, 'a');
  assert.deepEqual(reads, [1, 2]); assert.equal(result.events[0].text, 'Original request'); assert.equal(result.events[1].text, 'Observed reply');
  assert.equal(result.coverage.complete, false); assert.equal(result.coverage.errors[0].code, 'MIXED_TASK_TURN_EXCLUDED'); assert.equal(JSON.stringify(root), before);
  assert.match(result.note, /不推断触发与回复的配对关系/);
});
test('raw history bounds Unicode event content and explicitly reports truncation', async () => {
  const root = fixture(); root.context.state.turns = [{ id: 1, taskIds: ['a'], seqs: [1] }];
  const query = { async readEvent({ sessionId, seq }) { return { session: { id: sessionId, cwd: '/workspace' }, target: { seq, type: 'user/message', data: { content: [{ type: 'text', text: '😀'.repeat(12001) }] } } }; } };
  const result = await readAttributedTaskHistory(query, root, 'a');
  assert.equal(Array.from(result.events[0].text).length, 12000); assert.equal(result.events[0].truncated, true); assert.equal(result.coverage.complete, false);
});
test('pagination and identity failures remain explicit without leaking other sessions', async () => {
  const root = fixture(); root.context.state.turns.pop();
  const query = { async readEvent({ seq }) { return { session: { id: 'other', cwd: '/workspace' }, target: { seq, type: 'user/message', data: { content: [{ type: 'text', text: 'secret' }] } } }; } };
  const first = await readAttributedTaskHistory(query, root, 'a', { limit: 1 });
  assert.equal(first.nextOffset, 1); assert.deepEqual(first.events, []); assert.equal(first.coverage.errors[0].code, 'HISTORY_READ_FAILED');
  await assert.rejects(readAttributedTaskHistory(query, root, 'unknown'), /此根会话中没有该用户任务/);
  await assert.rejects(readAttributedTaskHistory(query, root, 'a', { limit: 100 }), /历史事件分页参数无效/);
  const unavailable = await readAttributedTaskHistory({}, root, 'a'); assert.equal(unavailable.coverage.errors[0].code, 'HOST_HISTORY_UNAVAILABLE');
});

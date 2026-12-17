import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { secretaryBudget } from '../../src/runtime/module-runtime.js';

test('secretary budget uses cumulative prompt tokens and half of the context window', () => {
  assert.equal(secretaryBudget({ uncachedInputTokens: 500000, outputTokens: 0 }, null).totalHit, true);
  assert.equal(secretaryBudget({ uncachedInputTokens: 1000, outputTokens: 0 }, { usedTokens: 500000, contextWindow: 1000000 }).contextHit, true);
  assert.equal(secretaryBudget({ uncachedInputTokens: 1000, outputTokens: 0 }, { usedTokens: 100, contextWindow: 1000000 }).hit, false);
});

test('Coordinator asks the Secretary and receives a typed report', async t => {
  const c = await conversation(t);
  const dispatched = await c.invoke('Coordinator', 'ask_secretary', { objective: '读取 tmp/test_data 的文件数量' });
  assert.ok(dispatched.queryId);
  const secretary = [...c.runtime.members.values()].find(member => member.service === 'secretary');
  assert.ok(secretary);
  assert.equal(secretary.busy, true);
  const tool = secretary.row.options.tools.find(item => item.name === 'submit_secretary_report');
  const report = await tool.execute({ status: 'done', summary: '共 3 个文件', evidence: [{ kind: 'read', count: 3 }] },
    { agent: secretary.row.agent, signal: new AbortController().signal, concludeTurn() {} });
  assert.equal(report.status, 'done');
  const relay = c.followups('secretary-result').at(-1);
  assert.equal(relay.result.summary, '共 3 个文件');
  assert.equal(c.root.record.queries.find(query => query.id === dispatched.queryId).status, 'completed');
  await c.runtime.afterTurn(secretary, { data: { reason: { kind: 'completed' } } });
  await c.drain(c.runtime);
  assert.equal(c.runtime.members.has(secretary.id), false);
});

test('Secretary without a typed report fails the query without pausing the root', async t => {
  const c = await conversation(t);
  const dispatched = await c.invoke('Coordinator', 'ask_secretary', { objective: '读取一个文件' });
  const secretary = [...c.runtime.members.values()].find(member => member.service === 'secretary');
  await c.runtime.afterTurn(secretary, { data: { reason: { kind: 'completed' } } });
  await c.drain(c.runtime);
  const query = c.root.record.queries.find(item => item.id === dispatched.queryId);
  assert.equal(query.status, 'failed');
  assert.equal(query.result.reason, 'ended_without_report');
  assert.equal(c.root.record.paused, false);
  assert.equal(c.runtime.members.has(secretary.id), false);
});

test('Secretary budget gate disables tools and injects a report prompt', async t => {
  const c = await conversation(t);
  await c.invoke('Coordinator', 'ask_secretary', { objective: '读取一个文件' });
  const secretary = [...c.runtime.members.values()].find(member => member.service === 'secretary');
  c.adapter.tokenUsage = async () => ({ uncachedInputTokens: 500000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  c.adapter.contextUsage = async () => ({ usedTokens: 100, contextWindow: 1000000 });
  c.adapter.setSubmissionOnly = async (row, enabled) => { row.submissionOnly = enabled; };
  const decision = { kind: 'continue', messages: [] };
  const out = await c.runtime.secretaryPreStep(secretary, { turn: 1, step: 2 }, decision);
  assert.equal(secretary.budgetFinalizing, true);
  assert.equal(secretary.row.submissionOnly, true);
  assert.equal(out.messages.length, 1);
  assert.match(out.messages[0].content[0].text, /Budget reached/);
  const query = c.root.record.queries.find(item => item.id === secretary.assignment.queryId);
  assert.equal(query.budget.totalHit, true);
});

test('Secretary report byte cap is enforced', async t => {
  const c = await conversation(t);
  await c.invoke('Coordinator', 'ask_secretary', { objective: '读取一个文件' });
  const secretary = [...c.runtime.members.values()].find(member => member.service === 'secretary');
  const tool = secretary.row.options.tools.find(item => item.name === 'submit_secretary_report');
  await assert.rejects(() => tool.execute({ status: 'done', summary: 'x'.repeat(5000) },
    { agent: secretary.row.agent, signal: new AbortController().signal, concludeTurn() {} }), /exceeds 4096 bytes/);
});

test('Secretary has a deterministic clock for date and weekday questions', async t => {
  const c = await conversation(t);
  await c.invoke('Coordinator', 'ask_secretary', { objective: '今天是周几？' });
  const secretary = [...c.runtime.members.values()].find(member => member.service === 'secretary');
  const tool = secretary.row.options.tools.find(item => item.name === 'now');
  assert.ok(tool);
  const result = await tool.execute({}, { agent: secretary.row.agent, signal: new AbortController().signal, concludeTurn() {} });
  assert.match(result.isoDate, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(result.weekday.length > 0);
  assert.equal(result.timeZone, Intl.DateTimeFormat().resolvedOptions().timeZone);
});

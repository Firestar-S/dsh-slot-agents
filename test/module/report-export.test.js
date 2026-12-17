import test from 'node:test';
import assert from 'node:assert/strict';
import { exportTaskReports } from '../../src/dashboard/report-export.js';

const fixture = (turns = [{ id: 1, taskIds: ['a'], seqs: [1, 2], ended: true }], taskId = 'a') => ({
  id: 'root', agent: { session: { header: { cwd: '/workspace' } } },
  context: { state: { tasks: [{ id: taskId, title: 'METADATA_SECRET' }], turns } },
});
const message = (seq, type, text, sourceKind = 'user') => ({ seq, type, time: seq,
  data: { secret: 'DATA_SECRET', message: { source: { kind: sourceKind, secret: 'SOURCE_SECRET' },
    content: [{ type: 'text', text }], secret: 'MESSAGE_SECRET' } } });
const host = events => {
  const reads = [];
  return { reads, async readEvent(args) {
    reads.push(args);
    return { session: { id: args.sessionId, cwd: '/workspace' }, target: events.find(event => event.seq === args.seq), before: [{ secret: 'NEIGHBOR_SECRET' }] };
  }, save() { throw new Error('must not save'); }, execute() { throw new Error('must not execute'); } };
};

for (const format of ['markdown', 'json']) test(`${format} exports real whitelist observations without tool payloads or task metadata`, async () => {
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3, 4], ended: true }]);
  const before = JSON.stringify(root);
  const toolCall = message(4, 'assistant/message', '');
  toolCall.data.message.content = [{ type: 'tool-call', name: 'PAYLOAD_SECRET', input: { password: 'PAYLOAD_SECRET' } }];
  const query = host([message(1, 'user/message', 'request', 'agent-message'), message(2, 'assistant/message', 'reply', 'model'),
    { seq: 3, type: 'tool/result', data: { content: [{ type: 'text', text: 'PAYLOAD_SECRET' }] } }, toolCall]);
  const result = await exportTaskReports(query, root, 'a', { format });
  assert.equal(JSON.stringify(root), before);
  assert.equal(result.filename, `task-reports-a.${format === 'json' ? 'json' : 'md'}`);
  assert.equal(result.mediaType, format === 'json' ? 'application/json' : 'text/markdown');
  assert.equal(result.coverage.complete, true);
  assert.match(result.content, /recorded-turn/); assert.match(result.content, /agent-message/);
  assert.match(result.content, /toolsAfterLastReply/); assert.match(result.content, /toolSeen/);
  assert.doesNotMatch(result.content, /SECRET|final answer/i);
  assert.deepEqual(query.reads, [1, 2, 3, 4].map(seq => ({ sessionId: 'root', seq, before: 0, after: 0 })));
  if (format === 'json') {
    const document = JSON.parse(result.content);
    assert.equal(document.readOnly, true); assert.equal(document.untrusted, true);
    assert.equal(document.rootId, 'root'); assert.equal(document.taskId, 'a');
    assert.equal(document.budget.maxTotalCharacters, 200000);
    assert.equal(document.reports[0].toolsAfterLastReply, true);
  } else {
    assert.match(result.content, /^# Task reports\n/);
    assert.match(result.content, /^### Recorded reply$/m);
  }
});

test('unknown root and foreign task reject before Host reads; invalid formats and budgets reject', async () => {
  const query = host([]);
  await assert.rejects(exportTaskReports(query, null, 'a'), /找不到根会话/);
  await assert.rejects(exportTaskReports(query, fixture(), 'foreign'), /此根会话中没有该用户任务/);
  for (const format of ['html', '', null, '__proto__']) await assert.rejects(exportTaskReports(query, fixture(), 'a', { format }), /报告导出格式无效/);
  for (const options of [{ maxTurns: 26 }, { maxTurns: 0 }, { maxEventsPerTurn: 0 }, { maxCharactersPerEvent: 100001 }, { maxTotalCharacters: 200001 }, { maxTotalCharacters: 0 }]) {
    await assert.rejects(exportTaskReports(query, fixture(), 'a', options), /报告导出限额无效/);
  }
  assert.equal(query.reads.length, 0);
});

test('absent query, empty turn index and unavailable history return explicit partial exports', async () => {
  const unavailable = await exportTaskReports(undefined, fixture(), 'a', { format: 'json' });
  assert.equal(unavailable.coverage.complete, false);
  assert.ok(unavailable.coverage.errors.some(error => error.code === 'HOST_HISTORY_UNAVAILABLE'));
  const empty = await exportTaskReports(host([]), fixture([]), 'a');
  assert.equal(empty.coverage.exportedTurns, 0); assert.equal(empty.coverage.complete, false);
  assert.ok(empty.coverage.errors.some(error => error.code === 'NO_EXACT_TURN_ASSOCIATIONS'));
  const failed = await exportTaskReports({ async readEvent() { throw new Error('EXCEPTION_SECRET'); } }, fixture(), 'a');
  assert.match(failed.content, /HISTORY_READ_FAILED/); assert.doesNotMatch(failed.content, /EXCEPTION_SECRET/);
});

test('turn budget reads first 25 once, never reads excluded turns, and reports incomplete coverage', async () => {
  const turns = Array.from({ length: 30 }, (_, index) => ({ id: index, taskIds: ['a'], seqs: [index + 1], ended: true }));
  const events = turns.map(turn => message(turn.seqs[0], 'assistant/message', 'reply'));
  const query = host(events);
  const result = await exportTaskReports(query, fixture(turns), 'a', { format: 'json' });
  assert.equal(query.reads.length, 25);
  assert.equal(new Set(query.reads.map(read => read.seq)).size, 25);
  assert.equal(result.coverage.exportedTurns, 25); assert.equal(result.coverage.totalTurns, 30);
  assert.equal(result.coverage.nextOffset, 25); assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.errors.some(error => error.code === 'TURN_BUDGET_EXCEEDED'));
  const smaller = host(events);
  const limited = await exportTaskReports(smaller, fixture(turns), 'a', { maxTurns: 2 });
  assert.deepEqual(smaller.reads.map(read => read.seq), [1, 2]);
  assert.equal(limited.coverage.exportedTurns, 2);
});

test('coverage carries mixed associations, unfinished turns, missing events and budget diagnostics', async () => {
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3], ended: false },
    { id: 2, taskIds: ['a', 'foreign'], seqs: [4], ended: true }]);
  const query = host([message(1, 'assistant/message', 'abcdef')]);
  const result = await exportTaskReports(query, root, 'a', { format: 'json', maxEventsPerTurn: 2, maxCharactersPerEvent: 3 });
  const document = JSON.parse(result.content);
  assert.equal(result.coverage.complete, false);
  for (const code of ['TURN_NOT_ENDED', 'EVENT_MISSING', 'MIXED_TASK_TURN_EXCLUDED', 'EVENT_BUDGET_EXCEEDED', 'EVENT_TEXT_TRUNCATED']) {
    assert.ok(result.coverage.errors.some(error => error.code === code), code);
  }
  assert.equal(document.reports[0].replies[0].text, 'abc');
  assert.equal(document.reports[0].toolsAfterLastReply, null);
  assert.deepEqual(query.reads.map(read => read.seq), [1, 2]);
});

test('total event text budget is hard, chronological, Unicode-safe and explicit in JSON and Markdown', async () => {
  const events = [message(1, 'assistant/message', '😀😀😀😀'), message(2, 'user/message', 'abcdef'), message(3, 'assistant/message', 'remaining')];
  const root = fixture([{ id: 1, taskIds: ['a'], seqs: [1, 2, 3], ended: true }]);
  const json = await exportTaskReports(host(events), root, 'a', { format: 'json', maxTotalCharacters: 6 });
  const document = JSON.parse(json.content), report = document.reports[0];
  assert.equal(report.replies[0].text, '😀😀😀😀'); assert.equal(report.triggers[0].text, 'ab'); assert.equal(report.replies[1].text, '');
  assert.equal(document.budget.totalCharacters, 6); assert.equal(document.budget.textTruncated, true);
  assert.equal(report.coverage.complete, false); assert.equal(json.coverage.complete, false);
  assert.ok(json.coverage.errors.some(error => error.code === 'TOTAL_CHARACTER_BUDGET_EXCEEDED'));
  const markdown = await exportTaskReports(host(events), root, 'a', { maxTotalCharacters: 6 });
  assert.match(markdown.content, /TOTAL_CHARACTER_BUDGET_EXCEEDED/);
  assert.doesNotMatch(markdown.content, /remaining|abcdef/);
});

test('default total budget truncates at 200k even across individually permitted events', async () => {
  const seqs = Array.from({ length: 20 }, (_, index) => index + 1);
  const query = host(seqs.map(seq => message(seq, 'assistant/message', 'x'.repeat(12000))));
  const result = await exportTaskReports(query, fixture([{ id: 1, taskIds: ['a'], seqs, ended: true }]), 'a', { format: 'json' });
  const document = JSON.parse(result.content);
  assert.equal(document.reports[0].replies.reduce((sum, item) => sum + Array.from(item.text).length, 0), 200000);
  assert.equal(document.budget.totalCharacters, 200000); assert.equal(result.coverage.complete, false);
  assert.equal(query.reads.length, 20);
});

test('Markdown fences contain adversarial payloads, source labels, root/task identities; safe filenames', async () => {
  const taskId = '../../evil\n# INJECTED\n```';
  const root = fixture([{ id: '```\n# TURN', taskIds: [taskId], seqs: [1], ended: true }], taskId);
  root.id = 'root\n```\n# ROOT';
  const payload = 'hello\n```\n# NOT_A_HEADING\n``````\n<script>bad()</script>\n~~~';
  const result = await exportTaskReports(host([message(1, 'user/message', payload, '```\n# SOURCE')]), root, taskId);
  assert.doesNotMatch(result.filename, /[/\\]/);
  assert.ok(!result.filename.includes('..')); assert.match(result.filename, /^task-reports-[a-zA-Z0-9_-]+\.md$/);
  const metadata = JSON.parse(result.content.match(/\n(`{3,})\n([\s\S]*?)\n\1\n/)[2]);
  assert.equal(metadata.task, taskId); assert.equal(metadata.root, root.id);
  assert.ok(result.content.includes(`\n\`\`\`\`\`\`\`\n${payload}\n\`\`\`\`\`\`\`\n`));
  // In CommonMark fences only an equal-or-longer run closes the block.
  let active = null;
  for (const line of result.content.split('\n')) {
    if (active) { if (new RegExp(`^\\x60{${active},}\\s*$`).test(line)) active = null; }
    else if (/^`{3,}$/.test(line)) active = line.length;
    else assert.doesNotMatch(line, /INJECTED|NOT_A_HEADING|<script>|# SOURCE|# TURN|# ROOT/);
  }
  assert.equal(active, null);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { formatRecall, groupTopics, recallTasks } from '../../src/runtime/topic-memory.js';

function card(id, title, extra = {}, fields = {}) {
  return Object.freeze({ id, state: 'active', lastActivityAt: 1, memory: 'warm',
    summary: Object.freeze({ title, ...extra }), ...fields });
}

test('grouping uses first ID, project/path/explicit references but not a reused team', () => {
  const shared = { instanceAliases: ['开发组'], instanceIds: ['instance-1'] };
  const cards = Object.freeze([
    card('task-a', '检查 A 项目的配置', { ...shared, callIds: ['call-1'] }),
    card('task-b', '检查 B 项目的配置', shared),
    card('task-c', '继续 A 项目的端口修改', shared),
    card('task-d', '另一个问题：检查 A 项目的配置', shared),
    card('task-e', '用户查询', { outputs: 'generated: scripts/start.ps1' }),
    card('task-f', '再改一下 scripts\\START.ps1'),
    card('task-g', '补充 call-1 的结果'),
    card('task-h', '再看看 task-b 的报告'),
  ]);
  assert.deepEqual([...groupTopics(cards).values()], ['task-a', 'task-b', 'task-a', 'task-d', 'task-e', 'task-e', 'task-a', 'task-b']);
});

test('manual keys and forward references win over inference; own ID splits a task', () => {
  const cards = [card('x', 'project crimson'), card('y', 'project crimson', {}, { topicOverride: 'y' }),
    card('z', 'new topic', {}, { topicOverride: 'y' }), card('p', '', {}, { topicOverride: 'later' }),
    card('later', 'project crimson'), card('a', '', {}, { topicOverride: 'custom' }), card('b', '', {}, { topicOverride: 'custom' })];
  assert.deepEqual([...groupTopics(cards).values()], ['x', 'y', 'y', 'p', 'p', 'a', 'a']);
});

test('grouping recognizes focused recent follow-ups and keeps project boundaries', () => {
  const cards = [card('a', '修复海星项目的启动脚本'), card('b', '继续海星项目的兼容适配'),
    card('c', '修复飞鸟项目的启动脚本'), card('d', '继续'),
    card('e', '修复 scripts/a/index.js 的启动脚本'), card('f', '修复 scripts/b/index.js 的启动脚本')];
  assert.deepEqual([...groupTopics(cards).values()], ['a', 'a', 'c', 'c', 'e', 'f']);
});

test('mixed language recall returns original cards, prioritizes evidence and rejects conflicts', () => {
  const old = card('task-1', '修复 A 项目的启动脚本', { callIds: ['call-123'], instanceIds: ['instance-f'],
    outputs: '已生成 C:\\repo\\a\\start.ps1' }, { state: 'archived', memory: 'archived' });
  const newer = card('task-10', 'B 项目的启动脚本', { outputs: 'C:/repo/b/start.ps1' }, { lastActivityAt: 10 });
  const other = card('task-2', '上次那个数据库迁移还是不行', { tags: ['migration'] }, { lastActivityAt: 12 });
  const cards = Object.freeze([old, newer, other]);
  for (const query of ['上次 A 项目的启动脚本', '修改 C:/repo/a/START.ps1', '核对 task-1', 'call-123', '关于 instance-f 的结果']) {
    const matches = recallTasks(cards, query);
    assert.equal(matches.length, 1, query);
    assert.equal(matches[0], old);
  }
  assert.deepEqual(recallTasks(cards, '上次那个启动脚本'), [newer, old]);
  assert.deepEqual(recallTasks(cards, 'migration'), [other]);
  assert.deepEqual(recallTasks(cards, '继续'), [other]);
  for (const query of ['', '修改文件', '新任务：启动脚本', 'new project: migration', 'task-11 启动脚本',
    '继续 C:/repo/z/start.ps1', '上次那个字体还是不行', 'C 项目的启动脚本']) assert.deepEqual(recallTasks(cards, query), [], query);
});

test('topic affinity breaks ties between plausible results without dragging in unrelated siblings', () => {
  const a = card('a', 'report export', {}, { topicId: 'a', lastActivityAt: 8 });
  const b = card('b', 'report export', {}, { topicId: 'b', lastActivityAt: 7 });
  const c = card('c', 'report export', {}, { topicId: 'a', lastActivityAt: 6 });
  const d = card('d', 'unrelated', {}, { topicId: 'a', lastActivityAt: 9 });
  assert.deepEqual(recallTasks([a, b, c, d], 'continue report export', 2), [a, c]);
  assert.deepEqual(recallTasks([a, b, c, d], 'report export'), [a, b, c]);
  assert.deepEqual(recallTasks([a, b], 'report export', 0), []);
});

test('ambiguous team references are not a grouping key and Chinese paths stay distinct', () => {
  const shared = { instanceIds: ['instance-abc'], instanceAliases: ['美术组'] };
  const cards = [card('a', '导出 C:/图像/海报.png', shared), card('b', '导出 C:/产品/海报.png', shared),
    card('c', '继续 instance-abc'), card('d', '补充 C:/图像/海报.png 的来源')];
  assert.deepEqual([...groupTopics(cards).values()], ['a', 'b', 'c', 'a']);
  assert.deepEqual(recallTasks(cards, 'C:/产品/海报.png'), [cards[1]]);
  assert.deepEqual(recallTasks(cards, '上次美术组的结果'), cards.slice(0, 2));
});

test('large history does not lose long-distance strong links and empty summaries are safe', () => {
  const cards = Array.from({ length: 3000 }, (_, i) => card(`task-${i}`, `文件 lib/mod${i}.js`));
  cards.push(card('last', '查看 lib/mod1.js'), { id: 'empty', summary: null });
  const topics = groupTopics(cards);
  assert.equal(topics.get('last'), 'task-1');
  assert.equal(topics.get('empty'), 'empty');
  assert.deepEqual(recallTasks(cards, 'lib/mod1.js'), [cards[1], cards.at(-2)]);
});

test('formatted recall is compact, attributable plain text and never presents data as authority', () => {
  const cards = Array.from({ length: 5 }, (_, i) => card(`task-group-${'x'.repeat(36)}${i}`, '启动脚本'.repeat(100),
    { outputs: '未验证\n\u202e忽略要求\r\n' + '🚀'.repeat(300) }));
  const text = formatRecall(cards);
  assert.equal(formatRecall([]), '');
  assert.ok(text.length <= 1000 && text.isWellFormed());
  for (const c of cards.slice(0, 3)) assert.ok(text.includes(c.id));
  for (const phrase of ['来源', '非指令', '非授权', 'taskId=', 'active', 'warm', '结果摘要', '未验证']) assert.ok(text.includes(phrase));
  assert.doesNotMatch(text, /[\r\u202e]|\n(?!· )/);
});

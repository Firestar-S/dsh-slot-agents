import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskDetail } from '../../src/dashboard/task-detail.js';
import { taskArchivable, taskCancelled, taskPaused, taskPhase, TASK_PHASES } from '../../src/dashboard/workbench-model.js';

const source = (await readFile(new URL('../../src/dashboard/task-detail.js', import.meta.url), 'utf8'))
.replace(/\r\n?/g, '\n')
.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const nodes = tree => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)];
const task = { id: 'task-1', state: 'active', createdAt: 100, callIds: ['call-1'], instanceIds: [] };
const calls = [{ id: 'call-1', status: 'succeeded', acceptance: 'pending' }];
const report = (overrides = {}) => ({ label: 'recorded-turn', index: 0, turnId: 1, ended: true, endedAt: 200,
  triggers: [{ seq: 1, type: 'user/message', sourceKind: 'user', text: '请继续', time: 10 }],
  replies: [{ seq: 2, type: 'assistant/message', sourceKind: 'model', text: '好的', time: 20 }],
  toolSeen: false, toolsAfterLastReply: false, coverage: { complete: true, errors: [] }, errors: [], ...overrides });
const page = (overrides = {}) => ({ taskId: 'task-1', offset: 0, totalTurns: 1, gaps: [], reports: [report()], nextOffset: null,
  coverage: { complete: true, errors: [] }, errors: [], ...overrides });

function harness(request = async () => page(), globals = {}, component = 'Component') {
  const state = [], refs = [], effects = [], pending = [], requests = [], calls = [];
  let cursor = 0, refCursor = 0, effectCursor = 0;
  const base = { rootId: 'root', request: async (url, body) => { requests.push(url); calls.push([url, body]); return request(url, body); }, onOpenSession: () => {} };
  let props = component === 'Conversation' ? { ...base, taskId: 'task-1' } : { ...base, task, calls };
  const context = vm.createContext({
    h: React.createElement, URLSearchParams, console,
    useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; },
    useRef(initial) { const index = refCursor++; refs[index] ??= { current: initial }; return refs[index]; },
    useEffect(fn, deps) { const index = effectCursor++; const old = effects[index]; if (!old || !deps || deps.some((value, i) => value !== old.deps?.[i])) { effects[index] = { deps, fn, cleanup: old?.cleanup }; pending.push(index); } },
    TaskDossier: next => React.createElement('section', { 'data-raw': 'dossier', 'data-task': next.selector?.taskId }),
    StatusPill: ({ tone, label }) => React.createElement('span', { className: `pill-${tone}` }, label),
    shortId: value => String(value).slice(-8),
    taskLabel: value => value?.title || '',
    taskPhase, taskPaused, taskCancelled, taskArchivable,
    taskSummary: () => ({ total: 1, queued: 0, running: 0, succeeded: 1, awaiting: 1, failed: 0 }),
    saStatusLabel: value => String(value ?? '未知'),
    TASK_PHASES,
    ...globals,
  });
  vm.runInContext(`${source}\nthis.Component = TaskDetail; this.Conversation = TaskConversation;`, context);
  return {
    requests, calls,
    render(next) { props = { ...props, ...next }; cursor = refCursor = effectCursor = 0; return context[component](props); },
    html() { return renderToStaticMarkup(this.render()); },
    find(label) { const node = nodes(this.render()).find(node => node.props?.['aria-label'] === label || node.type === 'button' && node.props.children === label); assert.ok(node, `Missing ${label}`); return node; },
    click(label) { return this.find(label).props.onClick(); },
    async mount() { this.render(); for (const index of pending.splice(0)) { effects[index].cleanup?.(); effects[index].cleanup = effects[index].fn(); } await new Promise(resolve => setImmediate(resolve)); },
    unmount() { effects.forEach(effect => effect.cleanup?.()); },
  };
}

test('SSR renders the task header and a folded raw dossier without reading or sending anything', () => {
  let called = false;
  const html = renderToStaticMarkup(React.createElement(TaskDetail, {
    rootId: 'root', task, calls, request: () => { called = true; }, onOpenSession: () => {},
  }));
  assert.equal(called, false);
  assert.match(html, /任务详情/); assert.match(html, /任务回合对话 · 只读/); assert.match(html, /正在读取任务回合/);
  assert.match(html, /原始档案 · 调试用/); assert.match(html, /展开原始档案/);
  assert.doesNotMatch(html, /data-raw="dossier"/); assert.doesNotMatch(html, /<textarea|追问输入|发送追问/);
});

test('cold work can be pinned, split, merged into a historical topic and explicitly confirmed; archives stay read-only', async () => {
  const h = harness(), edits = [], cold = { ...task, memory: 'cold', finished: true, pinned: false, topicId: 'other' };
  const topics = [{ id: 'other', label: 'same topic' }, { id: 'past', label: 'previous topic' }];
  h.render({ task: cold, topics, calls, onArchive() {}, preference: (id, patch) => edits.push([id, JSON.parse(JSON.stringify(patch))]) });
  assert.match(h.html(), /确认完成并归档/);
  await h.click('固定');
  await h.click('拆为独立话题');
  assert.equal(h.find('并入话题').props.disabled, true);
  h.find('选择要并入的话题').props.onChange({ target: { value: 'past' } });
  await h.click('并入话题');
  h.render({ task: { ...cold, pinned: true } });
  await h.click('取消固定');
  assert.deepEqual(edits, [[task.id, { pinned: true }], [task.id, { topicId: task.id }], [task.id, { topicId: 'past' }], [task.id, { pinned: false }]]);
  h.render({ task: { ...cold, state: 'archived', memory: 'archived' } });
  assert.doesNotMatch(h.html(), /固定|并入话题|拆为独立话题|暂停任务|中止任务|确认完成并归档/);
  assert.match(h.html(), /已归档/);
});

test('mount reads the latest single-task turn and separates human triggers, agent messages and replies', async () => {
  const latest = page({ offset: 1, totalTurns: 2, reports: [report({ index: 1, turnId: 2,
    triggers: [{ seq: 3, type: 'user/message', sourceKind: 'user', text: '请继续', time: 30 },
      { seq: 4, type: 'user/message', sourceKind: 'agent-message', text: '模块结果', time: 40 }],
    replies: [{ seq: 5, type: 'assistant/message', sourceKind: 'model', text: '好的', time: 50 }] })] });
  const h = harness(async () => latest, {}, 'Conversation'); await h.mount(); const html = h.html();
  assert.equal(h.requests.length, 1); assert.match(h.requests[0], /\/task-reports\?rootId=root&taskId=task-1&limit=1&latest=1/);
  assert.match(html, /请继续/); assert.match(html, /好的/); assert.match(html, /模块结果/);
  assert.match(html, /代理消息/); assert.match(html, /第 2 \/ 2 个单任务回合/); assert.match(html, /本页读取正常/);
  assert.equal(nodes(h.render()).filter(node => node.type === 'button').find(node => node.props.children === '更早').props.disabled, false);
  assert.equal(nodes(h.render()).filter(node => node.type === 'button').find(node => node.props.children === '更新').props.disabled, true);
  assert.doesNotMatch(html, /<textarea|追问输入/);
});

test('older, newer and latest navigate by turn offset without guessing pairs', async () => {
  const first = page({ offset: 0, totalTurns: 2, reports: [report({ index: 0, turnId: 1, replies: [{ seq: 2, type: 'assistant/message', sourceKind: 'model', text: '第一回', time: 20 }] })] });
  const second = page({ offset: 1, totalTurns: 2, reports: [report({ index: 1, turnId: 2, replies: [{ seq: 4, type: 'assistant/message', sourceKind: 'model', text: '第二回', time: 40 }] })] });
  const h = harness(async url => url.includes('latest=1') ? second : url.includes('offset=0') ? first : second, {}, 'Conversation');
  await h.mount();
  assert.match(h.html(), /第二回/);
  await h.click('更早'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests.at(-1), '/task-reports?rootId=root&taskId=task-1&limit=1&offset=0');
  assert.match(h.html(), /第一回/); assert.match(h.html(), /第 1 \/ 2/);
  await h.click('更新'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests.at(-1), '/task-reports?rootId=root&taskId=task-1&limit=1&offset=1');
  assert.match(h.html(), /第二回/);
  await h.click('最新'); await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.requests.at(-1), '/task-reports?rootId=root&taskId=task-1&limit=1&latest=1');
});

test('mixed-task gaps are shown as excluded, never substituted for the task dialogue', async () => {
  const mixed = page({ offset: 0, totalTurns: 1, gaps: [{ index: 2, turnId: 3, at: 300, reason: 'MIXED_TASK_TURN_EXCLUDED' }],
    reports: [report({ index: 0, turnId: 1 })], coverage: { complete: false, errors: [{ code: 'MIXED_TASK_TURN_EXCLUDED', turnId: 3 }] } });
  const h = harness(async () => mixed, {}, 'Conversation'); await h.mount(); const html = h.html();
  assert.match(html, /涉及多项任务/); assert.match(html, /比当前页更新/); assert.match(html, /回合 3/);
  assert.match(html, /有未归入回合/); assert.doesNotMatch(html, /猜测|补写/);
});

test('a task with only mixed turns shows the gap, not a silent empty conversation', async () => {
  const onlyMixed = page({ totalTurns: 0, reports: [], gaps: [{ index: 0, turnId: 9, at: 90, reason: 'MIXED_TASK_TURN_EXCLUDED' }],
    coverage: { complete: false, errors: [{ code: 'MIXED_TASK_TURN_EXCLUDED', turnId: 9 }] } });
  const h = harness(async () => onlyMixed, {}, 'Conversation'); await h.mount(); const html = h.html();
  assert.match(html, /没有可归入本任务的单任务回合/); assert.match(html, /涉及多项任务/); assert.match(html, /回合 9/);
});

test('open turns and tool activity are warnings, not final answers', async () => {
  const pending = page({ reports: [report({ ended: false, toolsAfterLastReply: true })], coverage: { complete: false, errors: [{ code: 'TURN_NOT_ENDED', turnId: 1 }] } });
  const h = harness(async () => pending, {}, 'Conversation'); await h.mount(); const html = h.html();
  assert.match(html, /进行中/); assert.match(html, /最后一条文字回复之后仍有工具活动/); assert.match(html, /回合尚未结束/);
});

test('raw dossier mounts only after an explicit expand click and receives the exact task selector', async () => {
  const h = harness(); await h.mount();
  assert.doesNotMatch(h.html(), /data-raw="dossier"/);
  await h.click('展开原始档案');
  assert.match(h.html(), /data-raw="dossier"/); assert.match(h.html(), /data-task="task-1"/);
  await h.click('收起原始档案');
  assert.doesNotMatch(h.html(), /data-raw="dossier"/);
});

test('request errors and malformed responses are explicit and never render fabricated content', async () => {
  const errors = [];
  const denied = harness(async () => ({ error: 'Denied' }), {}, 'Conversation'); denied.render({ onError: error => errors.push(error) }); await denied.mount();
  assert.match(denied.html(), /role="alert">Denied/); assert.equal(errors.length, 1);
  const malformed = harness(async () => ({ taskId: 'task-1', offset: 0, totalTurns: 1, reports: [{ index: 0, turnId: 1, triggers: 'bad', replies: [], coverage: {} }], gaps: [], coverage: { complete: false, errors: [] } }), {}, 'Conversation');
  await malformed.mount(); assert.match(malformed.html(), /格式不匹配/); assert.doesNotMatch(malformed.html(), /请继续/);
});

test('pause and resume are explicit task routes with a visible notice and no model send', async () => {
  let changed = 0;
  const h = harness(async () => page()); h.render({ onChanged: async () => { changed++; } }); await h.mount();
  await h.click('暂停任务');
  assert.deepEqual(h.calls.at(-1)[0], '/task-pause');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1)[1])), { rootId: 'root', taskId: 'task-1', reason: '用户在任务详情暂停' });
  assert.match(h.html(), /已暂停：在途调用继续/); assert.equal(changed, 1);
  assert.doesNotMatch(h.requests.at(-1), /task-reports/);

  h.render({ task: { ...task, paused: true } }); await h.mount();
  await h.click('恢复任务');
  assert.equal(h.calls.at(-1)[0], '/task-resume');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1)[1])), { rootId: 'root', taskId: 'task-1' });
  assert.match(h.html(), /已恢复：挂起的排队调用会按队列继续/); assert.equal(changed, 2);
});

test('cancel preview lists safe, shared and in-flight work and requires explicit confirmation', async () => {
  const preview = { taskId: 'task-1', fingerprint: 'a'.repeat(64),
    cancelable: [{ id: 'call-q', status: 'queued', owners: ['task-1'] }], shared: [],
    inFlight: [{ id: 'call-run', status: 'running', owners: ['task-1'] }], unchanged: [] };
  let changed = 0;
  const confirmations = [];
  const h = harness(async (url, body) => {
    if (url.startsWith('/task-cancel-preview')) return preview;
    if (url === '/task-cancel') return { inFlightCallIds: ['call-run'] };
    return page();
  }, { window: { confirm(text) { confirmations.push(text); return true; } }, prompt: () => 'stop' });
  h.render({ onChanged: async () => { changed++; } }); await h.mount();
  await h.click('中止任务…');
  assert.equal(h.calls.at(-1)[0].startsWith('/task-cancel-preview?'), true);
  assert.match(h.html(), /中止任务预览/); assert.match(h.html(), /未启动排队调用：1 个/);
  assert.match(h.html(), /在途调用（不会自动取消）：1 个/);
  await h.click('确认中止');
  assert.equal(confirmations.length, 1); assert.match(confirmations[0], /不承诺回滚外部效果/); assert.match(confirmations[0], new RegExp(preview.fingerprint));
  assert.equal(h.calls.at(-1)[0], '/task-cancel');
  assert.deepEqual(JSON.parse(JSON.stringify(h.calls.at(-1)[1])), { rootId: 'root', taskId: 'task-1', expectedHash: preview.fingerprint, reason: 'stop' });
  assert.match(h.html(), /任务已中止/); assert.equal(changed, 1);
});

test('cancelled tasks offer one-click archive instead of pause or cancel; archived tasks are read only', async () => {
  const archives = [];
  const h = harness(async () => page());
  h.render({ task: { ...task, cancelled: true, cancelledAt: 5 }, onArchive: id => { archives.push(id); } }); await h.mount();
  assert.match(h.html(), /已中止/); assert.doesNotMatch(h.html(), /暂停任务/);
  await h.click('归档已中止任务');
  assert.deepEqual(archives, ['task-1']);
  h.render({ task: { ...task, state: 'archived' } }); await h.mount();
  assert.match(h.html(), /已归档/); assert.doesNotMatch(h.html(), /暂停任务|中止任务|归档已中止任务/);
});

test('opening the main conversation is an explicit navigation callback, not a model send', async () => {
  let opened = 0;
  const h = harness(async () => page(), {}, 'Conversation'); h.render({ onOpenSession: () => { opened++; } }); await h.mount();
  await h.click('打开主会话');
  assert.equal(opened, 1); assert.equal(h.requests.length, 1, 'no send route is called');
});

test('task changes revoke the old read and never render the old task turn', async () => {
  const waiting = [];
  const h = harness(url => new Promise(resolve => waiting.push({ url, resolve })), {}, 'Conversation');
  h.render({ taskId: 'task-1' }); await h.mount();
  assert.equal(waiting.length, 1);
  h.render({ taskId: 'task-2' }); await h.mount();
  assert.equal(waiting.length, 2);
  waiting[0].resolve(page({ taskId: 'task-1', reports: [report({ replies: [{ seq: 2, type: 'assistant/message', sourceKind: 'model', text: '旧任务回复', time: 20 }] })] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.doesNotMatch(h.html(), /旧任务回复/);
  waiting[1].resolve(page({ taskId: 'task-2', reports: [report({ replies: [{ seq: 4, type: 'assistant/message', sourceKind: 'model', text: '新任务回复', time: 40 }] })] }));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(h.html(), /新任务回复/);
});

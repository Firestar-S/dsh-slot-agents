import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { TaskDossier } from '../../src/dashboard/dossier.js';
import { saStatusLabel, saRoleLabel, saDeliveryPurposeLabel } from '../../src/dashboard/zh-cn.js';
import { workbenchRequestTypeLabel } from '../../src/dashboard/workbench.js';
import { readTaskDossier } from '../../src/dashboard/dossier-service.js';

const source = (await readFile(new URL('../../src/dashboard/dossier.js', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const nodes = tree => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)];
function harness(request = async () => fixture(), globals = {}) {
  const state = [], refs = [], effects = [], pending = [], requests = [];
  let cursor = 0, refCursor = 0, effectCursor = 0;
  let props = { rootId: 'root', selector: { taskId: 'group', callId: 'call' }, request: async (...args) => { requests.push(args); return request(...args); } };
  const context = vm.createContext({
    h: React.createElement, encodeURIComponent, saStatusLabel, saRoleLabel, saDeliveryPurposeLabel, workbenchRequestTypeLabel,
    useState(initial) { const index = cursor++; if (!(index in state)) state[index] = initial; return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next; }]; },
    useRef(initial) { const index = refCursor++; refs[index] ??= { current: initial }; return refs[index]; },
    useEffect(fn, deps) { const index = effectCursor++; const old = effects[index]; if (!old || deps.some((value, i) => value !== old.deps[i])) { effects[index] = { deps, fn, cleanup: old?.cleanup }; pending.push(index); } },
    ...globals,
  });
  vm.runInContext(`${source}\nthis.Component = TaskDossier;`, context);
  return {
    requests,
    render(next) { props = { ...props, ...next }; cursor = refCursor = effectCursor = 0; return context.Component(props); },
    html() { return renderToStaticMarkup(this.render()); },
    find(label) { const node = nodes(this.render()).find(node => node.props?.['aria-label'] === label || node.type === 'button' && node.props.children === label); assert.ok(node, `Missing ${label}`); return node; },
    click(label) { return this.find(label).props.onClick(); },
    async mount() { this.render(); for (const index of pending.splice(0)) { effects[index].cleanup?.(); effects[index].cleanup = effects[index].fn(); } await new Promise(resolve => setImmediate(resolve)); },
    unmount() { effects.forEach(effect => effect.cleanup?.()); },
  };
}
async function fixture() {
  const call = { id: 'call', taskId: 'round', instanceId: 'instance', objective: '<script>unsafe()</script>', inputs: { brief: 'Requirement input' }, constraints: ['No writes'], acceptanceCriteria: ['Evidence required'], outputContract: { result: 'text' }, status: 'succeeded', result: { output: 'Business output', evidence: [{ path: '/private/no-read.txt' }] } };
  return readTaskDossier({ id: 'root', context: { state: { tasks: [{ id: 'group', callIds: ['call'], instanceIds: ['instance'], state: 'done' }] } }, registry: { record: { moduleCalls: [call] }, callRecord: id => id === 'call' ? call : null }, ledger: {
    rootId: 'root', listTasks: async () => [{ id: 'round', revision: 2, definition: { objective: 'Signed requirement', context: { callId: 'call', operation: 'work' } }, dispatch: { revision: 1, definition: { objective: 'Dispatched requirement' } }, signatures: [{ signerId: 'reviewer', verdict: 'accept', revision: 2 }], result: { evidence: 'Round evidence' } }],
    listArchived: async () => [], history: async () => [{ revision: 1, signed: true, signers: ['reviewer'] }],
  }, record: { requests: [{ id: 'request', callId: 'call', reason: 'Need clarification' }], deliveries: [{ id: 'delivery', callId: 'call', state: 'confirmed' }], interactions: [{ id: 'interaction', callId: 'call', payload: 'Business interaction' }] } }, { taskId: 'group', callId: 'call' });
}
const reportsPage = (taskId = 'group', offset = 0, nextOffset = null) => ({
  taskId, reports: [{ turnId: `turn-${offset}`, ended: true, endedAt: '2026-11-28',
    triggers: ['user', 'agent-message', 'scheduled'].map((sourceKind, index) => ({ seq: offset + index, type: 'message', sourceKind, text: `<script>trigger(${offset})</script> ${sourceKind}`, time: '2026-11-28' })),
    replies: [{ seq: offset + 4, type: 'message', sourceKind: 'assistant', text: `<img src=x onerror=unsafe()> reply(${offset}) & original`, time: '2026-11-28' }],
    toolsAfterLastReply: offset === 0 ? true : null,
    coverage: { complete: false, errors: ['Turn evidence unavailable'] },
  }], nextOffset, totalTurns: 6, coverage: { complete: false, errors: ['Some turns missing'] }, errors: ['Partial source'],
});
const exported = { content: '# Dossier\n<script>unsafe()</script>', filename: 'dossier.md', mediaType: 'text/markdown' };
const historyPage = (taskId = 'group', offset = 0, nextOffset = null) => ({
  taskId, events: [{ seq: offset + 1, type: 'message', time: '2026-11-28', text: `<script>raw(${offset})</script>\n<img src=x onerror=unsafe()> & plain`, untrusted: true }],
  offset, totalIndexedEvents: 21, nextOffset,
  coverage: { complete: false, attribution: 'single-task-turns-only', errors: ['Mixed turn excluded'] },
  note: 'Raw events, not reconstructed trigger/reply pairs.',
});

test('standalone SSR performs no requests and states coverage, human-only and artifact limits', () => {
  let called = false;
  const html = renderToStaticMarkup(React.createElement(TaskDossier, { rootId: '<root>', selector: { callId: 'call' }, request: () => { called = true; } }));
  assert.equal(called, false); assert.match(html, /仅供人工只读查阅/); assert.match(html, /尚未读取覆盖范围/);
  assert.match(html, /未接入宿主的触发与回复历史/); assert.match(html, /产物仅以引用形式呈现，并非备份/);
  assert.match(html, /&lt;root&gt;/); assert.match(html, /导出 Markdown/);
});

test('effect reads actual service JSON with exact scope and renders structured safe details', async () => {
  const h = harness(); await h.mount(); const html = h.html();
  assert.deepEqual(h.requests, [['/dossier?rootId=root&taskId=group&callId=call']]);
  for (const text of ['需求与契约', '模块调用', '内部工作轮次', '签名与修订历史', '输出、证据与产物引用', '相关请求', '相关交付', 'Signed requirement', 'Dispatched requirement', 'reviewer', 'Business output', 'Round evidence', 'Need clarification', '已确认', '覆盖不完整', '未接入触发与回复历史（TRIGGER_REPLY_NOT_CONNECTED）']) assert.ok(html.includes(text), text);
  assert.match(html, /<details open="">/); assert.match(html, /&lt;script&gt;unsafe\(\)&lt;\/script&gt;/); assert.doesNotMatch(html, /<script>|href="\/private|<a(?:\s|>)/);
  assert.equal(h.requests.length, 1, 'no arbitrary artifact path reads or model requests');
});

test('exports are click-only GETs and fall back to copyable plain content without browser APIs', async () => {
  const h = harness(async path => path.startsWith('/dossier-export') ? exported : fixture()); await h.mount();
  assert.equal(h.requests.length, 1); await h.click('导出 Markdown');
  assert.equal(h.requests[1][0], '/dossier-export?rootId=root&taskId=group&callId=call&format=markdown');
  assert.equal(h.find('档案导出内容').props.value, exported.content);
  assert.match(h.html(), /若未开始下载/); assert.doesNotMatch(h.html(), /<script>/);
  await h.click('导出 JSON'); assert.match(h.requests[2][0], /&format=json$/);
});

test('turn report exports are separate explicit task-only reads and never automatic or call-only', async () => {
  const reportExport = { ...exported, coverage: { complete: false, errors: [{ code: 'TURN_BUDGET_EXCEEDED', nextOffset: 25 }] } };
  const h = harness(async path => path.startsWith('/task-reports-export') ? reportExport : fixture()); await h.mount();
  assert.equal(h.requests.length, 1); await h.click('导出回合报告（Markdown）');
  assert.equal(h.requests[1][0], '/task-reports-export?rootId=root&taskId=group&format=markdown');
  assert.equal(h.find('档案导出内容').props.value, exported.content);
  assert.match(h.html(), /回合报告导出覆盖不完整/);
  assert.match(h.html(), /超过回合数上限（TURN_BUDGET_EXCEEDED）/);
  await h.click('导出回合报告（JSON）'); assert.match(h.requests[2][0], /format=json$/);
  h.render({ selector: { callId: 'call' } }); assert.doesNotMatch(h.html(), /导出回合报告/);
});

test('browser export uses Blob and temporary download anchor only after click, then releases URL', async () => {
  const actions = []; const anchor = { click() { actions.push(['click', this.href, this.download]); }, remove() { actions.push(['remove']); } };
  const h = harness(async () => exported, { Blob: class { constructor(parts, options) { actions.push(['blob', parts[0], options.type]); } }, URL: { createObjectURL() { actions.push(['url']); return 'blob:local'; }, revokeObjectURL(url) { actions.push(['revoke', url]); } }, document: { createElement(tag) { assert.equal(tag, 'a'); return anchor; }, body: { appendChild(node) { assert.equal(node, anchor); actions.push(['append']); } } } });
  h.render(); assert.equal(actions.length, 0); assert.equal(h.requests.length, 0);
  await h.click('导出 Markdown');
  assert.deepEqual(actions, [['blob', exported.content, exported.mediaType], ['url'], ['append'], ['click', 'blob:local', exported.filename], ['remove'], ['revoke', 'blob:local']]);
});

test('root or selector changes revoke stale loads, exports and old event handlers', async () => {
  for (const next of [{ rootId: 'other' }, { selector: { callId: 'new-call' } }]) {
    const waiting = []; const actions = [];
    const h = harness(() => new Promise(resolve => waiting.push(resolve)), { Blob: class {}, URL: { createObjectURL() { actions.push('download'); }, revokeObjectURL() {} }, document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } } });
    const oldRead = h.find('重新读取档案'), oldExport = h.find('导出 JSON');
    const loading = oldRead.props.onClick(), exporting = oldExport.props.onClick();
    h.render(next); waiting[0](await fixture()); waiting[1](exported); await Promise.all([loading, exporting]);
    assert.doesNotMatch(h.html(), /Business output|可复制的导出内容/); assert.equal(actions.length, 0);
    await oldRead.props.onClick(); await oldExport.props.onClick(); assert.equal(h.requests.length, 2);
  }
});

test('unmount revokes authority and stale errors do not call onError', async () => {
  let reject; const errors = []; const h = harness(() => new Promise((resolve, fail) => { reject = fail; }));
  h.render({ onError: error => errors.push(error) }); await h.mount(); h.unmount(); reject(new Error('late'));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(errors.length, 0);
});

test('request errors, missing capability, invalid selectors and mismatched identities are explicit', async () => {
  const errors = []; const h = harness(async () => ({ error: 'Denied' })); h.render({ onError: error => errors.push(error) }); await h.click('重新读取档案');
  assert.match(h.html(), /role="alert">Denied/); assert.equal(errors.length, 1);
  h.render({ request: undefined }); await h.click('重新读取档案'); assert.match(h.html(), /档案读取接口不可用/);
  const missing = harness(); missing.render({ selector: {} }); await missing.click('重新读取档案'); assert.equal(missing.requests.length, 0); assert.match(missing.html(), /请先选择任务或调用/);
  const mismatch = harness(async () => ({ ...await fixture(), identity: { rootId: 'other' } })); await mismatch.click('重新读取档案'); assert.match(mismatch.html(), /标识或格式不匹配/); assert.doesNotMatch(mismatch.html(), /Business output/);
});

test('latest reload wins and recreated parent scoped wrappers retain data and use newest capability', async () => {
  const waiting = []; const h = harness(() => new Promise(resolve => waiting.push(resolve)));
  const reload = h.find('重新读取档案');
  const first = reload.props.onClick(), second = reload.props.onClick();
  const newer = await fixture(); newer.calls[0].objective = 'Newest requirement';
  waiting[1](newer); await second; waiting[0](await fixture()); await first;
  assert.match(h.html(), /Newest requirement/); assert.doesNotMatch(h.html(), /&lt;script&gt;/);
  const old = h.find('导出 JSON'); let calls = 0;
  h.render({ request: async () => { calls++; return exported; } });
  assert.match(h.html(), /Newest requirement/);
  assert.equal(calls, 0, 'wrapper change itself does not request data');
  await old.props.onClick(); assert.equal(calls, 1, 'same-scope handlers use latest wrapper');
  h.render({ request: async () => { calls++; return exported; } });
  assert.match(h.html(), /可复制的导出内容/);
  await h.click('导出 JSON'); assert.equal(calls, 2);
});

test('partial browser APIs and download failures retain copyable export content', async () => {
  for (const globals of [
    { Blob: class {}, URL: {} },
    { Blob: class {}, URL: { createObjectURL() { throw new Error('Download unavailable'); }, revokeObjectURL() {} }, document: { createElement: () => ({ click() {}, remove() {} }), body: { appendChild() {} } } },
  ]) {
    const h = harness(async () => exported, globals); await h.click('导出 Markdown');
    assert.equal(h.find('档案导出内容').props.value, exported.content);
  }
});

test('raw task events never auto-read on mount, scope changes or call-only selection', async () => {
  const h = harness(); await h.mount();
  assert.equal(h.requests.length, 1); assert.match(h.requests[0][0], /^\/dossier\?/);
  assert.ok(h.find('读取原始任务事件'));
  h.render({ selector: { callId: 'call' } }); await h.mount();
  assert.equal(h.requests.length, 2); assert.ok(h.requests.every(([path]) => !path.startsWith('/task-history')));
  assert.match(h.html(), /请选择所属用户任务/);
  assert.equal(nodes(h.render()).some(node => node.type === 'button' && node.props.children === '读取原始任务事件'), false);
});

test('raw events click and paging use exact encoded task-only GETs and render escaped original text', async () => {
  const taskId = 't &?#';
  const h = harness(async path => historyPage(taskId, path.includes('offset=20') ? 20 : 0, path.includes('offset=20') ? null : 20));
  h.render({ rootId: 'r &?#', selector: { taskId, callId: 'ignored' } });
  assert.equal(h.requests.length, 0);
  await h.click('读取原始任务事件');
  assert.equal(h.requests[0][0], '/task-history?rootId=r%20%26%3F%23&taskId=t%20%26%3F%23&offset=0&limit=20');
  const html = h.html();
  assert.match(html, /&lt;script&gt;raw\(0\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=unsafe\(\)&gt; &amp; plain/);
  assert.doesNotMatch(html, /<script>|<img|dangerouslySetInnerHTML/);
  assert.match(html, /不包含涉及多项任务的回合/); assert.match(html, /原始任务历史不完整/);
  assert.match(html, /仅单任务回合（single-task-turns-only）/); assert.match(html, /不代表配对的触发与回复/);
  await h.click('继续读取原始任务事件');
  assert.equal(h.requests[1][0], '/task-history?rootId=r%20%26%3F%23&taskId=t%20%26%3F%23&offset=20&limit=20');
  assert.match(h.html(), /raw\(0\)/); assert.match(h.html(), /raw\(20\)/);
  assert.equal(nodes(h.render()).some(node => node.type === 'button' && node.props.children === '继续读取原始任务事件'), false);
});

test('raw history root and selection changes revoke late results, errors and retained handlers', async () => {
  for (const next of [{ rootId: 'other' }, { selector: { taskId: 'other' } }]) {
    for (const fail of [false, true]) {
      let resolve, reject; const errors = [];
      const h = harness(() => new Promise((yes, no) => { resolve = yes; reject = no; }));
      h.render({ onError: error => errors.push(error) });
      const old = h.find('读取原始任务事件'); const pending = old.props.onClick();
      h.render(next);
      if (fail) reject(new Error('late raw failure')); else resolve(historyPage());
      await pending; await old.props.onClick();
      assert.equal(h.requests.length, 1); assert.equal(errors.length, 0);
      assert.doesNotMatch(h.html(), /raw\(0\)|late raw failure/);
    }
  }
});

test('raw history handlers use latest same-scope parent capability without automatic reads', async () => {
  const h = harness(); const old = h.find('读取原始任务事件'); let count = 0;
  h.render({ request: async path => { count++; assert.equal(path, '/task-history?rootId=root&taskId=group&offset=0&limit=20'); return historyPage(); } });
  assert.equal(count, 0); await old.props.onClick(); assert.equal(count, 1);
  h.render({ request: async () => { count++; return historyPage(); } });
  assert.equal(count, 1); assert.match(h.html(), /raw\(0\)/);
});

test('task turn reports require explicit clicks and task selection, never auto-read on mount or scope changes', async () => {
  const h = harness(); await h.mount();
  assert.ok(h.find('读取任务回合报告'));
  assert.deepEqual(h.requests.map(([path]) => path), ['/dossier?rootId=root&taskId=group&callId=call']);
  h.render({ selector: { taskId: 'other' } }); await h.mount();
  h.render({ selector: { callId: 'call' } }); await h.mount();
  assert.ok(h.requests.every(([path]) => !path.startsWith('/task-reports')));
  assert.equal(nodes(h.render()).some(node => node.type === 'button' && node.props.children === '读取任务回合报告'), false);
  assert.match(h.html(), /不会根据调用推断所属任务/);
});

test('task reports page recorded turns with safe original text, exact source labels and incomplete/tool warnings', async () => {
  const taskId = 't &?#';
  const h = harness(async path => reportsPage(taskId, path.includes('offset=5') ? 5 : 0, path.includes('offset=5') ? null : 5));
  h.render({ rootId: 'r &?#', selector: { taskId, callId: 'not-in-reports-query' } });
  await h.click('读取任务回合报告');
  assert.deepEqual(h.requests, [['/task-reports?rootId=r%20%26%3F%23&taskId=t%20%26%3F%23&offset=0&limit=5']]);
  const html = h.html();
  for (const text of ['已记录回合', '已记录的触发事件', '已记录的回复', '来源类型', '用户（user）', '代理消息（agent-message）', '计划任务（scheduled）', '助手（assistant）', '回合结束时间', 'Some turns missing', 'Turn evidence unavailable', 'Partial source', '任务回合报告不完整', '本回合记录不完整', '最后记录回复之后仍有工具活动']) assert.ok(html.includes(text), text);
  assert.match(html, /&lt;script&gt;trigger\(0\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=unsafe\(\)&gt; reply\(0\) &amp; original/);
  assert.doesNotMatch(html, /<script>|<img|dangerouslySetInnerHTML/);
  await h.click('读取更多回合');
  assert.equal(h.requests[1][0], '/task-reports?rootId=r%20%26%3F%23&taskId=t%20%26%3F%23&offset=5&limit=5');
  assert.match(h.html(), /trigger\(0\)/); assert.match(h.html(), /trigger\(5\)/);
  assert.match(h.html(), /无法确定最后记录回复之后是否有工具活动/);
  assert.equal(nodes(h.render()).some(node => node.type === 'button' && node.props.children === '读取更多回合'), false);
  await h.click('读取任务回合报告');
  assert.doesNotMatch(h.html(), /trigger\(5\)/, 'explicit reload replaces old turns');
});

test('task reports revoke stale reads, paging and handlers across roots, selectors and unmount', async () => {
  for (const next of [{ rootId: 'other' }, { selector: { taskId: 'other' } }, { selector: { taskId: 'group', callId: 'other' } }, null]) {
    for (const fail of [false, true]) {
      let resolve, reject; const errors = [];
      const h = harness(async path => path.startsWith('/task-reports') ? reportsPage('group', 0, 5) : fixture());
      h.render({ onError: error => errors.push(error) }); await h.mount();
      await h.click('读取任务回合报告');
      h.render({ request: () => new Promise((yes, no) => { resolve = yes; reject = no; }) });
      const old = h.find('读取更多回合'), oldRead = h.find('读取任务回合报告');
      const pending = old.props.onClick();
      if (next) h.render(next); else h.unmount();
      if (fail) reject(new Error('late report failure')); else resolve(reportsPage('group', 5));
      await pending; await old.props.onClick(); await oldRead.props.onClick();
      assert.equal(errors.length, 0); assert.equal(h.requests.length, 2);
      assert.doesNotMatch(h.html(), /trigger\(5\)|late report failure/);
    }
  }
});

test('task report handlers use latest same-scope wrappers and retain incomplete coverage across pages', async () => {
  const h = harness(); const old = h.find('读取任务回合报告'); let count = 0;
  h.render({ request: async path => { count++; assert.equal(path, '/task-reports?rootId=root&taskId=group&offset=0&limit=5'); return reportsPage('group', 0, 5); } });
  assert.equal(count, 0); await old.props.onClick(); assert.equal(count, 1);
  h.render({ request: async () => { count++; return { ...reportsPage('group', 5), coverage: { complete: true, errors: [] } }; } });
  assert.equal(count, 1); assert.match(h.html(), /trigger\(0\)/);
  await h.click('读取更多回合'); assert.equal(count, 2);
  assert.match(h.html(), /任务回合报告不完整/); assert.match(h.html(), /Some turns missing/);
});

test('task reports preserve numeric and unknown host turn identity and ending metadata', async () => {
  for (const turn of [
    { turnId: 42, ended: true, endedAt: 1795863600000, toolsAfterLastReply: false },
    { turnId: null, ended: null, endedAt: null, toolsAfterLastReply: null },
  ]) {
    const page = reportsPage(); page.reports[0] = { ...page.reports[0], ...turn };
    const h = harness(async () => page); await h.click('读取任务回合报告');
    assert.match(h.html(), /trigger\(0\)/); assert.doesNotMatch(h.html(), /标识或格式不匹配/);
    if (turn.turnId === 42) assert.match(h.html(), /已记录回合 · 42/);
  }
});

test('task report failures and malformed scope, paging or coverage never fabricate report content', async () => {
  for (const response of [
    { error: 'Reports denied' }, { ...reportsPage(), taskId: 'other' },
    { ...reportsPage(), nextOffset: 0 }, { ...reportsPage(), coverage: null },
    { ...reportsPage(), reports: [{ ...reportsPage().reports[0], toolsAfterLastReply: undefined }] },
  ]) {
    const h = harness(async () => response); await h.click('读取任务回合报告');
    assert.match(h.html(), /Reports denied|任务回合报告响应的标识或格式不匹配/);
    assert.doesNotMatch(h.html(), /trigger\(0\)/);
  }
  const h = harness(); h.render({ request: undefined }); await h.click('读取任务回合报告');
  assert.match(h.html(), /档案读取接口不可用/); assert.equal(h.requests.length, 0);
  h.render({ rootId: '' }); await h.click('读取任务回合报告');
  assert.match(h.html(), /请先选择根会话/); assert.equal(h.requests.length, 0);
});

test('only-call selection encodes IDs and malformed exports cannot initiate downloads', async () => {
  const h = harness(async () => ({ content: 'invalid' })); h.render({ rootId: 'r & x', selector: { callId: 'c?#' } }); await h.click('导出 JSON');
  assert.equal(h.requests[0][0], '/dossier-export?rootId=r%20%26%20x&callId=c%3F%23&format=json'); assert.match(h.html(), /导出响应无效/);
});

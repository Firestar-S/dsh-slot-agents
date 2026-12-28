import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CallPanel } from '../../src/dashboard/call-panel.js';

const materialHash = '0123456789abcdef'.repeat(4);
const parent = { id: 'p', status: 'running', ownerId: 'root', objective: '核对材料' };
function panel(call, callMode = 'list', options = {}) {
  return renderToStaticMarkup(React.createElement(CallPanel, {
    calls: [call], filteredCalls: [call], instances: [], rootId: 'root', callMode,
    card: ({ children }) => children, button: label => React.createElement('button', null, label), ...options,
  }));
}

function region(html) {
  const section = html.match(/<section aria-label="严格双读">.*?<\/section>/s)?.[0];
  assert.ok(section);
  assert.doesNotMatch(section, /<button|<input|<select|<textarea|<a\b|role="button"/);
  return section;
}

function dual(left, right, ready = false) {
  return { ...parent, parallelRead: { materialHash, ready, active: true, branches: [
    { alias: '甲', attempt: 1, ...left }, { alias: '乙', attempt: 1, ...right },
  ] } };
}

test('strict parent projection exposes only reader progress and fingerprint, not inputs or raw history', async () => {
  const { dashboardReadModel } = await import('../../src/dashboard/read-model.js');
  const child = { id: 'c', parentCallId: 'p', status: 'succeeded', acceptance: 'pending' };
  const record = { enabled: true, paused: false, moduleCalls: [{ ...parent, inputs: { material: 'PRIVATE' }, parallelRead: { materialHash,
    branches: [{ alias: 'left', attempts: ['c'] }, { alias: 'right', attempts: [] }] } }, child] };
  const state = await dashboardReadModel({}, { status: () => ({ calls: [parent, child] }) }, { id: 'root', record });
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE|attempts/);
  assert.equal(state.calls[1].parallelRead, undefined);
  const html = panel(state.calls[0]);
  for (const text of ['严格双读', '暂不可汇总', 'left', '1 轮', '待主管验收', 'right', '0 轮', '等待自动派发', materialHash.slice(0, 12)]) {
    assert.ok(html.includes(text), text);
  }
  assert.match(html, /<button>查看输出与证据/);
  assert.match(region(html), /已验收 0\/2.*材料指纹（前12位）/);
  assert.doesNotMatch(html, /0123456789abc|团队推进中/);
  assert.doesNotMatch(panel(state.calls[1]), /严格双读|材料指纹/);
});

test('reader phases and shared retry budget are read-only in both call layouts', () => {
  const retry = panel(dual({ status: 'pending', canRetry: true }, { status: 'running' }));
  assert.match(retry, /待主管验收.*阅读中.*共享一次重做机会.*说明驳回原因/);
  const exhausted = panel(dual({ status: 'accepted', attempt: 2 }, { status: 'rejected' }), 'board');
  assert.match(region(exhausted), /已验收 1\/2.*甲.*2 轮.*已验收.*乙.*1 轮.*重做次数已用尽.*主管应停止汇总并报告驳回原因/);
  assert.doesNotMatch(exhausted, /主管可重做|主管可汇总/);
  assert.match(panel(dual({ status: 'reviewing' }, { status: 'blocked' })), /派发前审签中.*受阻.*主管需核查调用.*不可直接重做/);
  assert.match(panel(dual({ status: 'accepted' }, { status: 'accepted' }, true), 'board'), /主管可汇总/);
});

test('inactive dual reads show facts, not instructions, even when both readers were accepted', () => {
  for (const [status, options, expected] of [
    ['succeeded', {}, '父调用成功'], ['cancelled', {}, '父调用已取消'], ['failed', {}, '父调用失败'],
    ['paused', {}, '父调用已暂停'], ['running', { paused: true, workDisabled: true }, '团队已暂停'],
    ['running', { workDisabled: true }, '团队已禁用'], ['running', {}, '双读已停止'],
  ]) {
    for (const call of [dual({ status: 'accepted' }, { status: 'accepted' }, true),
      dual({ status: 'pending', canRetry: true }, { status: 'preparing' }), dual({ status: 'blocked' }, { status: 'rejected' })]) {
      call.status = status;
      call.parallelRead.active = false;
      const html = region(panel(call, 'list', options));
      assert.ok(html.includes(expected), expected);
      assert.match(html, call.parallelRead.ready ? /已验收 2\/2/ : /已验收 0\/2/);
      assert.doesNotMatch(html, /主管|重做机会|等待自动派发|可汇总/);
    }
  }
});

test('unknown reader stage has a neutral fallback', () => {
  const html = region(panel(dual({ status: 'PRIVATE' }, { status: 'accepted' })));
  assert.match(html, /阶段未知/);
  assert.doesNotMatch(html, /PRIVATE|主管可汇总/);
});

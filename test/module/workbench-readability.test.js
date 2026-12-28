import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { CallToolbar, MemberCards, RequestInbox, WORKBENCH_STYLE } from '../../src/dashboard/workbench.js';
import { TaskBoard } from '../../src/dashboard/task-board.js';

const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));
const buttons = element => !element?.props ? [] : element.type === 'button' ? [element] : React.Children.toArray(element.props.children).flatMap(buttons);

test('task badges use root hold and task-specific evidence without claiming ongoing execution', () => {
  const activeTasks = [{ id: 't', state: 'active', callIds: ['a'] }];
  const calls = [{ id: 'a', objective: '文档', status: 'running' }];
  const board = overrides => render(TaskBoard, { activeTasks, calls, instances: [], state: { calls, paused: true, ...overrides }, button: () => null });
  const html = board({ deliveries: [{ callId: 'a', state: 'unconfirmed' }] });
  assert.match(html, /结果待核实/);
  assert.doesNotMatch(html, /1 进行中/);
  assert.match(board({ deliveries: [{ callId: 'other', state: 'sent' }] }), /等待团队恢复/);
  assert.match(board({ paused: false, issues: [{ kind: 'retry', callId: 'a' }] }), /模型重试中/);
});

test('actionable requests precede read-only requests and show named senders', () => {
  const request = { from: 's', status: 'open', canResolve: true };
  const state = { sessions: [{ id: 's', displayName: '技术美术师' }], requests: [
    { ...request, id: '1', reason: '团队内部', to: 'supervisor' }, { ...request, id: '2', reason: '需要答复', to: 'root' },
  ] };
  const html = render(RequestInbox, { state, rootId: 'root' });
  assert.ok(html.indexOf('需要答复') < html.indexOf('团队内部'));
  assert.match(html, /技术美术师 → 你/);
  assert.equal(state.requests[0].id, '1');
  assert.match(render(RequestInbox, { state, rootId: 'root', disabled: true }), /暂不能答复/);
});

test('member dialogue has a keyboard action; double-click on rename does not navigate', () => {
  const opened = [];
  const view = MemberCards({ sessions: [{ id: 's', role: 'Agent', displayName: '技术美术师' }], openSession: id => opened.push(id), onRenameMember() {} });
  const member = React.Children.toArray(view.props.children)[0];
  member.props.onDoubleClick({ target: { closest: () => true } });
  assert.deepEqual(opened, []);
  buttons(view).find(node => node.props.children === '查看对话').props.onClick();
  assert.deepEqual(opened, ['s']);
});

test('clear both call filters and adapt to narrow embedded workbenches', () => {
  const updates = [];
  const view = CallToolbar({ query: 'foo', status: 'paused', statuses: ['paused'], mode: 'list', onStatus: s => updates.push(s), onQuery: q => updates.push(q) });
  buttons(view).find(node => node.props.children === '清除筛选').props.onClick();
  assert.deepEqual(updates, ['', 'all']);
  assert.match(WORKBENCH_STYLE, /@container \(max-width:620px\)/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { owned, canPause, canResume, canRetry, canResolve, instanceForest, contextLabel, filterCalls, createStateLoader, callPhase, callPhaseMeta, callLane, groupCallsByLane, operationalSummary, instanceTone, sessionStateTone, CALL_LANES, taskCalls, taskPhase, taskHasAnomaly, taskSummary, taskConfirmBlockers, taskConfirmable, taskArchivable, taskPaused, taskCancelled, taskLabel, TASK_PHASES } from '../../src/dashboard/workbench-model.js';
import { OrganizationTree, RequestInbox, HandoffSummary, CallCollection, CallToolbar, MemberCards, memberDisplayName } from '../../src/dashboard/workbench.js';
import { taskWorkspace, searchTaskHistory } from '../../src/dashboard/workbench-model.js';

test('management policy requires explicit owner and exact supported transitions', () => {
  for (const status of ['validating', 'running', 'waiting-request', 'paused', 'cancel-requested', 'succeeded', 'failed']) {
    const call = { ownerId: 'root', status };
    assert.equal(canPause(call, 'root'), ['running', 'waiting-request'].includes(status));
    assert.equal(canResume(call, 'root'), status === 'paused');
    assert.equal(canPause(call, 'other'), false);
    assert.equal(canResume(call, 'other'), false);
  }
  assert.equal(owned({}, 'root'), false);
  assert.equal(canRetry({ ownerId: 'root', status: 'creating', canRetryInstantiation: true }, 'root'), true);
  for (const item of [{ status: 'failed', canRetryInstantiation: true }, { status: 'creating' }, { status: 'creating', canRetryInstantiation: false }]) assert.equal(canRetry({ ownerId: 'root', ...item }, 'root'), false);
  assert.equal(canResolve({ to: 'root', status: 'open', canResolve: true }, 'root'), true);
  assert.equal(canResolve({ to: 'supervisor', status: 'open', canResolve: true }, 'root'), false);
  assert.equal(canResolve({ to: 'root', status: 'open' }, 'root'), false);
});

test('organization recursively renders members with one explicit session state and unknown telemetry', () => {
  const instances = [{ id: 'a', alias: 'A' }, { id: 'b', alias: 'B', ownerGroupId: 'a' }, { id: 'c', ownerGroupId: 'd' }, { id: 'd', ownerGroupId: 'c' }];
  const forest = instanceForest(instances);
  assert.equal(forest[0].children[0].item.id, 'b');
  assert.equal(forest.length, 2);
  const html = renderToStaticMarkup(React.createElement(OrganizationTree, { instances, sessions: [
    { id: 'role', role: 'Reviewer', instanceId: 'b', sessionState: 'unknown', stateReason: '宿主状态不可用', contextUsage: null },
    { id: 'idle', role: 'Agent', instanceId: 'b', sessionState: 'ready', stateReason: '在线空闲，可立即接收交接', contextUsage: null },
  ], renderInstance: item => React.createElement('span', null, item.id), openSession() {} }));
  assert.match(html, /<summary>B<\/summary>/);
  assert.match(html, /Reviewer/); assert.match(html, /未知/); assert.match(html, /宿主状态不可用/);
  assert.match(html, /可接单/); assert.match(html, /在线空闲，可立即接收交接/);
  assert.match(html, /上下文用量：未知/); assert.doesNotMatch(html, /打开会话/);
  assert.doesNotMatch(html, /忙碌：|可用：/);
  assert.equal(contextLabel({ known: false, percent: 0 }), '上下文用量：未知');
  assert.equal(contextLabel({ percent: 0 }), '上下文用量：0%');
});

test('member cards render role plus authored position names for differentiation', () => {
  const html = renderToStaticMarkup(React.createElement(MemberCards, { sessions: [
    { id: 'agent-porter', role: 'Agent', position: 'porter', sessionState: 'ready', stateReason: '在线空闲，可立即接收交接', contextUsage: null },
    { id: 'agent-named', role: 'Agent', position: 'worker', displayName: 'porter-1', sessionState: 'ready', stateReason: '在线空闲，可立即接收交接', contextUsage: null },
    { id: 'agent-validator', role: 'Agent', position: 'validator', sessionState: 'ready', stateReason: '在线空闲，可立即接收交接', contextUsage: null },
    { id: 'reviewer-one', role: 'Reviewer', position: 'reviewer', sessionState: 'ready', stateReason: '在线空闲', contextUsage: null },
    { id: 'root', role: 'Coordinator', sessionState: 'ready', stateReason: '在线空闲', contextUsage: null },
  ], openSession() {}, onRenameMember() {} }));
  assert.match(html, /Agent · porter/);
  assert.match(html, /Agent · validator/);
  assert.match(html, /<strong>porter-1<\/strong>/);
  assert.match(html, /Agent · worker/);
  assert.match(html, /改名/);
  assert.match(html, /<strong>Reviewer<\/strong>/);
  assert.doesNotMatch(html, /Reviewer · reviewer/);
  assert.match(html, /<strong>Coordinator<\/strong>/);
  assert.match(html, /agent-porter/);
  assert.equal(memberDisplayName({ role: 'Agent', position: ' porter ' }), 'Agent · porter');
});

test('member session states render one label and tone for every documented value', () => {
  const expectations = [
    ['working', '执行中', 'sa-pill-blue'],
    ['draining', '收敛中', 'sa-pill-amber'],
    ['queued', '待接收', 'sa-pill-violet'],
    ['ready', '可接单', 'sa-pill-green'],
    ['blocked', '已阻塞', 'sa-pill-amber'],
    ['unknown', '未知', 'sa-pill-gray'],
  ];
  for (const [state, label, pill] of expectations) {
    const html = renderToStaticMarkup(React.createElement(OrganizationTree, { instances: [{ id: 'i', alias: 'I' }],
      sessions: [{ id: 's', role: 'Agent', instanceId: 'i', sessionState: state, stateReason: `${label}原因`, contextUsage: null }],
      renderInstance: () => null, openSession() {} }));
    assert.match(html, new RegExp(`${pill}[^>]*>`), state);
    assert.match(html, new RegExp(`>${label}<`), state);
    assert.match(html, new RegExp(`${label}原因`), state);
    assert.equal(sessionStateTone(state), pill.replace('sa-pill-', ''));
  }
});

test('legacy projection without sessionState still derives a conservative member state', () => {
  const html = renderToStaticMarkup(React.createElement(OrganizationTree, { instances: [{ id: 'i', alias: 'I' }], sessions: [
    { id: 'w', role: 'Agent', instanceId: 'i', busy: true, available: false, contextUsage: null },
    { id: 'r', role: 'Agent', instanceId: 'i', busy: false, available: true, contextUsage: null },
    { id: 'o', role: 'Agent', instanceId: 'i', live: false, busy: null, available: false, contextUsage: null },
  ], renderInstance: () => null, openSession() {} }));
  assert.match(html, /执行中/);
  assert.match(html, /可接单/);
  assert.doesNotMatch(html, /已离线/);
});

test('retired or historical members are omitted from project member cards', () => {
  const offline = renderToStaticMarkup(React.createElement(OrganizationTree, { instances: [{ id: 'i', alias: 'I' }], sessions: [
    { id: 'retired', role: 'Reviewer', instanceId: 'i', sessionState: 'offline', stateReason: '非在线会话：仅保留历史引用', contextUsage: null },
    { id: 'live', role: 'Agent', instanceId: 'i', sessionState: 'ready', stateReason: '在线空闲', contextUsage: null },
  ], renderInstance: () => null, openSession() {} }));
  assert.match(offline, /Agent/); assert.doesNotMatch(offline, /Reviewer/); assert.doesNotMatch(offline, /仅保留历史引用/);
  const retiredGroup = renderToStaticMarkup(React.createElement(OrganizationTree, { instances: [{ id: 'i', alias: 'I', status: 'retired' }], sessions: [
    { id: 'stale', role: 'Supervisor', instanceId: 'i', sessionState: 'ready', stateReason: '在线空闲', contextUsage: null },
  ], renderInstance: () => null, openSession() {} }));
  assert.doesNotMatch(retiredGroup, /Supervisor/);
});

test('call filters do not confuse completion or acceptance with user task archival', () => {
  const calls = [{ id: 'a', objective: 'Ship Alpha', status: 'succeeded', acceptance: 'pending' }, { id: 'b', objective: 'Beta', status: 'paused', acceptance: 'accepted' }];
  assert.deepEqual(filterCalls(calls, 'alpha', 'all'), [calls[0]]);
  assert.deepEqual(filterCalls(calls, '', 'paused'), [calls[1]]);
  const html = renderToStaticMarkup(React.createElement(CallCollection, { calls, mode: 'board', renderCall: item => React.createElement('p', { key: item.id }, item.objective) }));
  assert.match(html, /调用状态：成功/); assert.match(html, /调用状态：已暂停/); assert.doesNotMatch(html, /归档/);
  const toolbar = renderToStaticMarkup(React.createElement(CallToolbar, { query: '', status: 'paused', mode: 'list', statuses: ['paused'] }));
  assert.match(toolbar, /aria-label="搜索调用"/); assert.match(toolbar, /aria-label="调用状态"/);
  assert.match(toolbar, /value="all">全部/); assert.match(toolbar, /value="paused" selected="">已暂停/);
  assert.match(toolbar, /列表视图/); assert.match(toolbar, /看板视图/);
});

test('requests and handoff supervision remain visible without a root pause', () => {
  const state = { paused: false, requests: [{ id: 'r', to: 'owner', from: 'sender', status: 'open', reason: '<unsafe>', canResolve: true }], deliveries: [{ id: 'd', state: 'unconfirmed', purpose: 'response' }], calls: [{ id: 'c', status: 'failed' }], supervision: [{ callId: 'c', stall: true }] };
  const html = renderToStaticMarkup(React.createElement(RequestInbox, { state, rootId: 'root', resolve() {} }));
  assert.match(html, /&lt;unsafe&gt;/); assert.match(html, /disabled=""/); assert.match(html, /只读/);
  const summary = renderToStaticMarkup(React.createElement(HandoffSummary, { state }));
  assert.match(summary, /待交接 1/); assert.match(summary, /异常 1/); assert.match(summary, /停滞 1/);
  assert.match(summary, /疑似停滞，待复核/);
  state.calls[0].status = 'paused';
  assert.match(renderToStaticMarkup(React.createElement(HandoffSummary, { state })), /疑似停滞 0.*c · 已暂停/);
  state.requests[0].planRevision = { taskId: 'prior-work', atRevision: 3 };
  state.requests[0].assignment = { callId: 'call-abc' };
  const approval = renderToStaticMarkup(React.createElement(RequestInbox, { state, rootId: 'root', resolve() {} }));
  assert.match(approval, /申请追加一次计划修订/);
  assert.match(approval, /call-abc.*prior-work.*已用 3 次.*approve.*reject 将取消该调用/);
});

test('state loader deduplicates reads and rejects superseded/unmounted commits', async () => {
  const reads = [], commits = [];
  const loader = createStateLoader(signal => new Promise(resolve => reads.push({ signal, resolve })), value => commits.push(value));
  const first = loader.load();
  assert.equal(loader.load(), first);
  await Promise.resolve(); assert.equal(reads.length, 1);
  loader.invalidate(); assert.equal(reads[0].signal.aborted, true);
  const second = loader.load(); await Promise.resolve();
  reads[1].resolve('new'); await second;
  reads[0].resolve('old'); await first;
  assert.deepEqual(commits, ['new']);
  const third = loader.load(); await Promise.resolve(); loader.cancel();
  assert.equal(reads[2].signal.aborted, true); reads[2].resolve('unmounted'); await third;
  await loader.load(); assert.equal(reads.length, 3); assert.deepEqual(commits, ['new']);
});

test('call phase merges protocol status and acceptance into one scannable state per lane', () => {
  const rows = [
    [{ status: 'validating', acceptance: 'pending' }, 'reviewing', 'active', '审阅中'],
    [{ status: 'running', acceptance: 'pending' }, 'working', 'active', '进行中'],
    [{ status: 'waiting-request', acceptance: 'pending' }, 'working', 'active', '进行中'],
    [{ status: 'paused', acceptance: 'pending' }, 'paused', 'active', '已暂停'],
    [{ status: 'cancel-requested', acceptance: 'pending' }, 'cancelling', 'active', '取消中'],
    [{ status: 'succeeded', acceptance: 'pending' }, 'accepting', 'accept', '待验收'],
    [{ status: 'succeeded', acceptance: 'accepted' }, 'done', 'done', '已完成'],
    [{ status: 'succeeded', acceptance: 'rejected' }, 'rejected', 'error', '输出已拒绝'],
    [{ status: 'failed', acceptance: 'pending' }, 'failed', 'error', '失败'],
    [{ status: 'indeterminate', acceptance: 'pending' }, 'uncertain', 'error', '结果不确定'],
    [{ status: 'cancelled', acceptance: 'pending' }, 'cancelled', 'done', '已取消'],
    [{ status: 'mystery' }, 'unknown', 'done', '未知'],
  ];
  for (const [call, phase, lane, label] of rows) {
    assert.equal(callPhase(call), phase);
    assert.equal(callLane(call), lane);
    assert.equal(callPhaseMeta(call).label, label);
  }
  assert.deepEqual(CALL_LANES.map(lane => lane.id), ['active', 'accept', 'error', 'done']);
  const groups = groupCallsByLane([{ status: 'running' }, { status: 'succeeded', acceptance: 'pending' }, { status: 'failed' }, { status: 'failed' }]);
  assert.equal(groups.get('active').length, 1); assert.equal(groups.get('accept').length, 1); assert.equal(groups.get('error').length, 2);
});

test('operational summary separates running, human acceptance, requests and anomalies', () => {
  const summary = operationalSummary({
    calls: [{ status: 'running' }, { status: 'succeeded', acceptance: 'pending' }, { status: 'failed' }, { status: 'indeterminate' }],
    rootId: 'root', requests: [{ status: 'open', to: 'root', canResolve: true }, { status: 'closed' },
      { status: 'open', to: 'root', canResolve: false }, { status: 'open', to: 'supervisor', canResolve: true }],
    supervision: [{ stall: true }, { stall: false }],
    instances: [{ contextPressure: { over: true } }, {}],
  });
  assert.equal(summary.active.length, 1);
  assert.equal(summary.awaiting.length, 1);
  assert.equal(summary.exceptional.length, 2);
  assert.equal(summary.requests.length, 1);
  assert.equal(summary.stalled, 1);
  assert.equal(summary.anomalies, 3, 'legacy event counts must not inflate faults');
  assert.equal(instanceTone('busy'), 'blue'); assert.equal(instanceTone('idle'), 'green');
  assert.equal(instanceTone('creating'), 'violet'); assert.equal(instanceTone('retired'), 'gray');
});

test('member cards explain repeated errors without declaring the task stalled', () => {
  const sessions = [1, 2].map(period => ({ id: String(period), role: 'Agent', sessionState: 'working',
    repeatedFailure: { tool: 'read', period, repeats: 3 } }));
  const html = renderToStaticMarkup(React.createElement(MemberCards, { sessions }));
  assert.match(html, /read 同参数、同一错误连续出现至少 3 次/);
  assert.match(html, /2 步失败序列已重复至少 3 次/);
  assert.match(html, /仅提醒，未暂停/);
  assert.doesNotMatch(html, /已停滞|死循环/);
  const tree = renderToStaticMarkup(React.createElement(OrganizationTree, { instances: [{ id: 'team' }],
    sessions: sessions.map(s => ({ ...s, instanceId: 'team' })), renderInstance: () => null }));
  assert.match(tree, /<summary>team.*工具重复失败 · 2 人.*<\/summary>/);
});

test('task projection keeps the human unit at task level and treats calls as internal evidence', () => {
  const calls = [
    { id: 'c1', status: 'succeeded', acceptance: 'pending', objective: '内部目标一' },
    { id: 'c2', status: 'running', acceptance: 'pending', objective: '内部目标二' },
    { id: 'c3', status: 'failed', acceptance: 'pending', objective: '内部目标三' },
  ];
  const task = { id: 'task-1', state: 'active', callIds: ['c1', 'c2'] };
  assert.equal(taskPhase(task, calls), 'working');
  assert.deepEqual(taskCalls(task, calls).map(call => call.id), ['c1', 'c2']);
  assert.equal(taskLabel(task, calls), '内部目标一');
  assert.equal(taskHasAnomaly(task, calls), false);
  assert.equal(taskPhase({ ...task, callIds: ['c1'] }, calls), 'confirm');
  assert.equal(taskConfirmable({ ...task, callIds: ['c1'] }, { calls }), true);
  assert.deepEqual(taskConfirmBlockers({ ...task, callIds: ['c1'] }, { calls, deliveries: [{ callId: 'c1' }] }), ['仍有未落定投递']);
  assert.deepEqual(taskConfirmBlockers({ ...task, callIds: ['c1'], instanceIds: ['i1'] },
    { calls: [{ id: 'c1', status: 'succeeded', acceptance: 'accepted' }], deliveries: [{ instanceId: 'i1' }] }), ['仍有未落定投递']);
  assert.equal(taskConfirmable({ ...task, callIds: ['c1'] }, { calls, requests: [{ status: 'open', assignment: { callId: 'c1' } }] }), false);
  assert.equal(taskHasAnomaly({ ...task, callIds: ['c3'] }, calls), true);
  assert.equal(taskPhase({ ...task, callIds: [] }, calls), 'confirm');
  assert.equal(taskConfirmable({ ...task, callIds: [] }, { calls: [] }), true);
  assert.deepEqual(taskConfirmBlockers({ ...task, callIds: [] }, { calls: [] }), []);
  assert.equal(taskPhase({ ...task, callIds: [], provisional: true }, calls), 'queued');
  assert.equal(taskPhase({ ...task, callIds: ['c4'] }, [{ id: 'c4', status: 'queued' }]), 'waiting');
  assert.equal(taskPhase({ ...task, state: 'archived' }, calls), 'archived');
  assert.equal(taskPhase({ ...task, paused: true }, calls), 'paused');
  assert.equal(taskPhase({ ...task, cancelled: true }, calls), 'cancelled');
  assert.equal(taskPaused({ ...task, paused: true }), true); assert.equal(taskCancelled({ ...task, cancelled: true }), true);
  assert.equal(taskArchivable({ ...task, callIds: ['c1'] }, { calls }), true);
  assert.equal(taskArchivable({ ...task, callIds: ['c2'] }, { calls }), false);
  assert.equal(taskArchivable({ ...task, cancelled: true, callIds: ['c1'] }, { calls }), true);
  assert.deepEqual(TASK_PHASES.paused, { label: '已暂停', tone: 'amber', lane: 'working' });
  assert.deepEqual(TASK_PHASES.cancelled, { label: '已中止', tone: 'gray', lane: 'cancelled' });
  assert.deepEqual(taskSummary({ ...task, callIds: ['c1', 'c2', 'c3'] }, calls), { total: 3, queued: 0, running: 1, succeeded: 1, failed: 1, awaiting: 1 });
  assert.equal(callPhase({ status: 'queued' }), 'queued');
  assert.equal(callPhaseMeta({ status: 'queued' }).label, '排队中');
  assert.deepEqual(taskSummary({ ...task, callIds: ['c4'] }, [{ id: 'c4', status: 'queued' }]), { total: 1, queued: 1, running: 0, succeeded: 0, failed: 0, awaiting: 0 });
  assert.deepEqual(TASK_PHASES.confirm, { label: '已收尾', tone: 'gray', lane: 'recent' });
});

test('topic priority preserves alerts and pinned work without reviving archived work or transferring calls', () => {
  const active = { state: 'active', memory: 'warm', finished: true };
  const tasks = [
    { ...active, id: 'a', title: '一期', lastActivityAt: 500 },
    { ...active, id: 'b', topicId: 'a', callIds: ['x'] },
    { ...active, id: 'c', topicId: 'a', finished: false, lastActivityAt: 600 },
    { ...active, id: 'd', attention: true, lastActivityAt: 300 },
    { ...active, id: 'e', pinned: true, lastActivityAt: 1 },
    { ...active, id: 'f', lastActivityAt: 100 },
    { ...active, id: 'g', memory: 'cold', lastActivityAt: 50 },
    { ...active, id: 'h', state: 'archived', attention: true, pinned: true, archivedAt: 2 },
    { ...active, id: 'i', finished: false },
  ];
  const workspace = taskWorkspace(tasks, [{ id: 'x', status: 'failed', delivery: { artifacts: ['check.ps1'] } }]);
  assert.deepEqual(workspace.lanes.attention.map(topic => topic.id), ['a', 'd']);
  assert.deepEqual(workspace.lanes.attention[0].entries.map(item => item.task.id), ['b', 'c', 'a']);
  assert.deepEqual(workspace.lanes.working.map(topic => topic.id), ['i']);
  assert.equal(workspace.workingCount, 2);
  assert.equal(workspace.lanes.attention[0].count, 3);
  assert.deepEqual(workspace.lanes.recent.map(topic => topic.id), ['e', 'f']);
  assert.deepEqual(workspace.history.map(item => item.id), ['g', 'h']);
  assert.deepEqual(searchTaskHistory(workspace, '一期 .PS1').map(item => item.id), ['b']);
  assert.deepEqual(workspace.byTask.get('a').own, []);
  assert.equal(workspace.anomalies, 1);
});

test('retired project groups are merged into one collapsed section and remain individually expandable', () => {
  const instances = [
    { id: 'live', alias: 'Live', status: 'idle' },
    { id: 'old-a', alias: 'Old A', status: 'retired' },
    { id: 'old-b', alias: 'Old B', status: 'retired' },
  ];
  const html = renderToStaticMarkup(React.createElement(OrganizationTree, { instances,
    sessions: [], renderInstance: item => React.createElement('span', null, item.alias), openSession() {} }));
  assert.match(html, /已退役项目组 · 2/);
  assert.match(html, /<details class="sa-org-retired-group">/);
  assert.match(html, /Old A/);
  assert.match(html, /Old B/);
  assert.ok(html.indexOf('Live') < html.indexOf('已退役项目组 · 2'), 'active groups stay before the retired bucket');
});

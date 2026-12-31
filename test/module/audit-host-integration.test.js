import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { apply, currentRuntime } from '../../src/plugin.js';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';
import { HostAdapter } from '../../src/runtime/host-adapter.js';
import * as workbench from '../../src/dashboard/workbench.js';
import * as workbenchModel from '../../src/dashboard/workbench-model.js';
import * as dashboardLabels from '../../src/dashboard/zh-cn.js';
import * as overview from '../../src/dashboard/overview.js';
import { AssetWorkspace } from '../../src/dashboard/asset-workspace.js';
import { TaskDossier } from '../../src/dashboard/dossier.js';
import { TaskDetail, TASK_DETAIL_STYLE } from '../../src/dashboard/task-detail.js';
import { CALL_TERMINAL } from '../../src/core/taxonomy.js';
import { createRequest, createScopedRequest, isPresenceRetryable } from '../../src/dashboard/request.js';
import { RawDetail } from '../../src/dashboard/raw-detail.js';
import { TaskBoard } from '../../src/dashboard/task-board.js';
import { InstancePanel } from '../../src/dashboard/instance-panel.js';
import { CallPanel } from '../../src/dashboard/call-panel.js';
import { DASHBOARD_STYLE } from '../../src/dashboard/styles.js';

// Reproduce the actual Host ordering: setup -> serial agent/created -> factory
// resolves. This is an integration contract test, not a real GUI/model acceptance.
test('creation-in-flight role is never auto-initialized as a root by plugin listeners', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'audit-host-created-'));
  const listeners = new Map(), effects = [], agents = new Map(), commands = new Map();
  const ctx = {
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    on(name, fn) { const rows = listeners.get(name) ?? []; rows.push(fn); listeners.set(name, rows); return () => {}; },
    inject() {}, get() { return undefined; },
    storageDomain: { async open() { return { table() { return { get() {}, async put() {} }; }, async close() {} }; } },
    commands: { register(command) { commands.set(command.name, command); } },
    agentPresets: { async mount() {}, async resolve() { return {}; } },
    agents: { list: () => [...agents.values()], get: id => agents.get(id) },
  };
  const emit = async (name, ...args) => { for (const fn of listeners.get(name) ?? []) await fn(...args); };
  await apply(ctx);
  const runtime = currentRuntime(), initialized = [], requestGates = [];
  runtime.initialize = async agent => { initialized.push(agent.id); };
  ctx.agents.create = async options => {
    const own = new Map();
    const agent = { id: options.sessionId, status: 'idle', session: { header: { cwd: workspace, agentPreset: 'slot-agents-worker' }, snapshotEvents: () => [] },
      ctx: { on(name) { requestGates.push(name); return () => {}; }, tools: {
        schemas: () => [...own.values()], guard: () => () => {}, restrict: () => () => {},
        register(definition) { own.set(definition.name, definition); return () => own.delete(definition.name); },
      }, systemPrompt: { section: () => () => {} } }, cancel() {} };
    await options.setup(agent.ctx, agent);
    assert.equal(runtime.adapter.isRoleSession(agent.id), true);
    assert.equal(runtime.adapter.isRoleSession('root'), false);
    agents.set(agent.id, agent);
    await emit('agent/created', { agent });
    return { agent, async dispose() { agents.delete(agent.id); } };
  };
  t.after(async () => {
    for (const dispose of effects.reverse()) await dispose?.();
    assert.equal(resolve(workspace), workspace);
    assert.ok(workspace.startsWith(join(tmpdir(), 'audit-host-created-')));
    await rm(workspace, { recursive: true, force: true });
  });
  const rootAgent = { ctx: {}, session: { header: { cwd: workspace } } };
  const role = await runtime.adapter.createRole({ id: 'pending-provisioner', rootAgent, role: 'Provisioner', presetId: 'slot-agents-worker', prompt: 'Role prompt', tools: [] });
  assert.deepEqual(initialized, [], 'announced role must not recursively create another native root');
  assert.equal(requestGates.includes('agent/request'), false, 'root request gate must not be installed on an owned role');
  await role.dispose();
  assert.equal(runtime.adapter.isRoleSession(role.id), false);
});

test('disposing a creation-in-flight role retains its guard through late handle drain', async () => {
  let releaseFactory, setupComplete;
  const factoryGate = new Promise(resolve => { releaseFactory = resolve; });
  const setupDone = new Promise(resolve => { setupComplete = resolve; });
  const guards = new Set(), restrictions = new Set(); let drains = 0;
  const agent = { id: 'pending', ctx: { tools: {
    schemas: () => [], guard(fn) { guards.add(fn); return () => guards.delete(fn); },
    restrict(filter) { restrictions.add(filter); return () => restrictions.delete(filter); },
  }, systemPrompt: { section: () => () => {} }, on: () => () => {} }, cancel() {} };
  const adapter = new HostAdapter({ effect: () => {}, agentPresets: { async mount() {} }, agents: {
    async create(options) {
      await options.setup(agent.ctx, agent); setupComplete(); await factoryGate;
      return { agent, async dispose() {
        drains++;
        assert.equal(guards.size, 1, 'owned agent drains while guarded');
        assert.equal(restrictions.size, 1, 'role restriction survives until handle drain');
        assert.match([...guards][0]({ agent, name: 'bash' }), /quarantined/);
      } };
    },
  } });
  const creation = adapter.createRole({ id: 'pending', role: 'Provisioner', rootAgent: { ctx: {} }, presetId: 'safe', prompt: 'Role prompt', tools: [] });
  const rejected = assert.rejects(creation, /disposed before its handle returned/);
  await setupDone;
  const disposal = adapter.rows.get('pending').dispose();
  assert.equal(adapter.isRoleSession('pending'), true, 'disposing role remains reserved until Host drain completes');
  await assert.rejects(adapter.createRole({ id: 'pending', role: 'Provisioner', rootAgent: { ctx: {} }, presetId: 'safe', prompt: 'Role prompt', tools: [] }), /already bound/);
  assert.equal(guards.size, 1);
  assert.equal(restrictions.size, 1);
  releaseFactory();
  await Promise.all([disposal, rejected]);
  assert.equal(drains, 1);
  assert.equal(guards.size, 0);
  await adapter.dispose();
});

function serverFixture() {
  const agent = { id: 'root', status: 'idle', session: { header: {} } };
  const root = { id: 'root', agent, coordinator: { row: { agent } }, record: { deliveries: [] } };
  let allowed = true, instantiated = 0;
  const runtime = { roots: new Map([['root', root]]), root: () => root,
    status: () => ({ rootId: 'root', calls: [{ id: 'active', status: 'running' }] }),
    async serial(_id, fn) { return fn(); }, authorized: () => allowed,
    async instantiate() { instantiated++; return {}; }, async executeTool(_root, _member, name, args) { return { name, args }; }, async save() {}, async kick() {} };
  const ctx = { get: () => ({ requestRejection: () => undefined }), agents: { get: () => agent } };
  return { root, runtime, deny() { allowed = false; }, get instantiated() { return instantiated; }, async invoke(operation, body) {
    const req = Readable.from(body ? [JSON.stringify(body)] : []);
    req.method = body ? 'POST' : 'GET'; req.url = '/?rootId=root'; req.headers = { 'content-type': 'application/json' };
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(body); } };
    await moduleDashboardHandler(ctx, runtime, operation)(req, res);
    return res;
  } };
}

test('state exposes exact pending recovery identity and no acknowledged delivery or assignment payload', async () => {
  const h = serverFixture();
  h.root.record.deliveries = [
    { id: 'done', state: 'acknowledged' }, { id: 'cancelled', state: 'cancelled' },
    { id: 'query-delivery', sessionId: 'clerk', state: 'unconfirmed', assignment: { purpose: 'query', queryId: 'q1', secret: 'not status' }, envelope: { header: { interactionId: 'interaction-1' }, payload: { secret: 'private' } } },
    { id: 'active-delivery', sessionId: 'worker', state: 'sent', callId: 'active', assignment: { purpose: 'execute' } },
  ];
  const res = await h.invoke('state');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.deliveries, [
    { id: 'query-delivery', sessionId: 'clerk', state: 'unconfirmed', callId: null, instanceId: null, targetInstanceId: null, queryId: 'q1', purpose: 'query', interactionId: 'interaction-1', canAbandon: true },
    { id: 'active-delivery', sessionId: 'worker', state: 'sent', callId: 'active', instanceId: null, targetInstanceId: null, queryId: null, purpose: 'execute', interactionId: null, canAbandon: false },
  ]);
  assert.equal(JSON.stringify(res.body).includes('private'), false);
});


test('generic dashboard action cannot abandon deliveries without an owner preview', async () => {
  const h = serverFixture();
  const args = { decision: 'abandon-delivery', deliveryId: 'query-delivery', reason: 'unknown outcome accepted' };
  const res = await h.invoke('action', { rootId: 'root', name: 'recover_root', args });
  assert.notEqual(res.status, 200, JSON.stringify(res.body));
});

const source = await readFile(new URL('../../src/dashboard/module-client.js', import.meta.url), 'utf8');
function clientFixture(initial = [], fetch = async () => ({ ok: true, json: async () => ({}) }), globals = {}) {
  const state = [...initial], effects = [], requests = []; let cursor = 0;
  const context = vm.createContext({ h: React.createElement,
    useState(value) { const index = cursor++; if (!(index in state)) state[index] = value; return [state[index], next => { state[index] = next; }]; },
    useEffect(fn) { effects.push(fn); }, URLSearchParams, AbortController, setTimeout, clearTimeout, AssetWorkspace, TaskDossier, TaskDetail, TASK_DETAIL_STYLE, CALL_TERMINAL, createRequest, createScopedRequest, isPresenceRetryable, RawDetail, TaskBoard, InstancePanel, CallPanel, DASHBOARD_STYLE, ...workbench, ...workbenchModel, ...dashboardLabels, ...overview,
    fetch: async (...args) => { requests.push(args); return fetch(...args); }, ...globals });
  vm.runInContext(source.replace(/\r\n?/g, '\n').replace(/^import .*;\n/gm, '').replace(/^export /gm, '') + '\nthis.ModuleView=ModuleView;this.RootPresence=RootPresence;', context);
  return { state, effects, requests, context, render(root = 'root') { cursor = 0; return context.ModuleView({ sessionId: root }); } };
}
function nodes(tree) { return tree && typeof tree === 'object' ? Array.isArray(tree) ? tree.flatMap(nodes) : [tree, ...nodes(tree.props?.children)] : []; }
const snapshot = { rootId: 'root', enabled: true, paused: false, instances: [{ id: 'instance-a', ownerId: 'root', alias: 'Team A', status: 'idle' }], calls: [{ id: 'call-a', ownerId: 'root', status: 'succeeded', acceptance: 'pending', objective: 'secret A objective' }] };
const button = (tree, text) => nodes(tree).find(node => node.type === 'button' && node.props.children === text);

test('request keeps a pending-session error code and the presence probe retries it', async () => {
  const request = createRequest(async () => ({ ok: false, status: 409, json: async () => ({ error: 'Root session is still loading', code: 'ROOT_SESSION_PENDING' }) }));
  let failure;
  await request('/setup').catch(error => { failure = error; });
  assert.equal(failure.status, 409);
  assert.equal(failure.code, 'ROOT_SESSION_PENDING');
  assert.equal(isPresenceRetryable(failure), true);
  const rejected = new Error('需要指定正在运行的根会话');
  rejected.status = 400;
  assert.equal(isPresenceRetryable(rejected), false);

  const responses = [
    { ok: false, status: 409, json: async () => ({ error: 'Root session is still loading', code: 'ROOT_SESSION_PENDING' }) },
    { ok: true, status: 200, json: async () => ({ loaded: true, eligible: false, native: true, slotAgents: true }) },
  ];
  const scheduled = [], active = [];
  const h = clientFixture([], async () => responses.shift(), {
    setTimeout(fn) { scheduled.push(fn); return scheduled.length; },
    clearTimeout() {},
  });
  h.context.RootPresence({ sessionId: 'root', setActive: value => active.push(value) });
  const cleanup = h.effects.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(active, [false]);
  assert.equal(scheduled.length, 1, 'a pending session schedules another probe');
  scheduled.shift()();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(active, [false, true]);
  assert.equal(scheduled.length, 0, 'a loaded root stops probing');
  cleanup();
});

test('a blocked root retains its workbench without claiming to be loaded', async () => {
  const active = [];
  const h = clientFixture([], async () => ({ ok: true, json: async () => ({ loaded: false, eligible: false, recoveryRequired: true }) }));
  h.context.RootPresence({ sessionId: 'root', setActive: value => active.push(value) });
  const cleanup = h.effects.at(-1)();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(active, [true]);
  cleanup();
});





test('request metrics only count actionable human requests; read-only requests remain visible', () => {
  const hidden = [
    { id: 'internal', status: 'open', to: 'supervisor', canResolve: true },
    { id: 'stale', status: 'open', to: 'root', canResolve: false },
    { id: 'closed', status: 'closed', to: 'root', canResolve: true },
  ];
  const render = requests => renderToStaticMarkup(clientFixture([{ ...snapshot, requests, tasks: [], deliveries: [] }]).render());
  assert.doesNotMatch(render(hidden), /个请求等待你决定|需要你决定/);
  const html = render([...hidden, { id: 'live', status: 'open', to: 'root', canResolve: true }]);
  assert.match(html, /有 1 个请求等待你决定/);
  assert.match(html, /1 个请求待处理/);
  assert.match(html, /只读：此请求发给所属负责人/);
});

test('read-only retry reports an unchanged writer conflict', async () => {
  const state = { rootId: 'root', recovery: { sessionId: 's', role: 'Agent', tasks: [], sessions: [{ id: 's', displayName: '分镜' }] } };
  const h = clientFixture([state], async () => ({ ok: true, json: async () => state }));
  await button(h.render(), '重试恢复').props.onClick();
  assert.match(renderToStaticMarkup(h.render()), /同一岗位仍被占用/);
});

test('top-level uncertain work previews the exact call and cancel never submits', async () => {
  const paused = { ...snapshot, paused: true, calls: [{ ...snapshot.calls[0], status: 'paused' }],
    issues: [{ kind: 'uncertain', owner: '你', title: '执行结果待核实', callId: 'call-a', decision: 'abandon-call' }] };
  const h = clientFixture([paused], async () => ({ ok: true, json: async () => ({ token: 'test', label: 'Team A', callIds: ['call-a'], deliveryIds: ['d'], taskIds: [] }) }),
    { prompt: () => 'checked', confirm: () => false });
  const view = h.render();
  assert.equal(button(view, '仅恢复从未发送的工作'), undefined);
  await button(view, '预览并结束这项工作').props.onClick();
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0][0], /recovery-preview$/);
  assert.equal(JSON.parse(h.requests[0][1].body).callId, 'call-a');
});

const retryPanel = { ...snapshot, paused: true, pauseReason: 'Agent Host error: pool exhausted: codex/[private-account]',
  calls: [{ ...snapshot.calls[0], status: 'paused', objective: '整理文档：仅应出现在档案中的详细说明' }],
  deliveries: [{ id: 'd', sessionId: 's', state: 'unconfirmed', purpose: 'execute', callId: 'call-a' }],
  sessions: [{ id: 's', role: 'Agent', position: 'technical_artist', displayName: '技术美术师' }],
  issues: [{ kind: 'resource', title: '模型请求失败' }, { kind: 'uncertain', owner: '你', title: '执行结果待核实', callId: 'call-a', decision: 'abandon-call', deliveryIds: ['d'] }] };

test('retry uses only the confirmed delivery token and refreshes the workbench', async () => {
  const h = clientFixture([retryPanel], async url => ({ ok: true, json: async () => url.endsWith('retry-preview')
    ? { token: 'one-use', label: '整理文档', queuedCount: 2 } : url.endsWith('retry-confirm') ? { summary: '已安排重试' } : snapshot }),
  { confirm: text => { assert.match(text, /旧执行已结束/); assert.match(text, /重复写入/); assert.match(text, /不会抢先执行.*2 项/); return true; } });
  const view = h.render(), html = renderToStaticMarkup(view);
  assert.match(html, /技术美术师 · 整理文档/);
  assert.match(html, /执行待核实/);
  assert.doesNotMatch(html, /private-account|等待显式恢复/);
  await button(view, '检查并重试本步骤').props.onClick();
  assert.equal(h.requests.length, 3);
  assert.match(h.requests[0][0], /retry-preview$/);
  assert.deepEqual(JSON.parse(h.requests[0][1].body), { rootId: 'root', deliveryId: 'd' });
  assert.match(h.requests[1][0], /retry-confirm$/);
  assert.deepEqual(JSON.parse(h.requests[1][1].body), { rootId: 'root', deliveryId: 'd', token: 'one-use' });
  assert.match(h.requests[2][0], /state\?/);
  assert.match(renderToStaticMarkup(h.render()), /已安排重试/);
});

test('cancelled, ambiguous or incomplete retry previews never commit', async () => {
  for (const token of ['', 'one-use']) {
    let asked = false;
    const h = clientFixture([retryPanel], async () => ({ ok: true, json: async () => ({ token, label: '整理文档', queuedCount: 1 }) }),
      { confirm: () => { asked = true; return false; } });
    await button(h.render(), '检查并重试本步骤').props.onClick();
    assert.equal(asked, !!token); assert.equal(h.requests.length, 1);
  }
  const multiple = { ...retryPanel, issues: [{ ...retryPanel.issues[1], deliveryIds: ['a', 'b'] }] };
  assert.equal(button(clientFixture([multiple]).render(), '检查并重试本步骤'), undefined);
});

test('retry requires exactly one direct unconfirmed execution in the team and explains blockers', () => {
  const [d] = retryPanel.deliveries;
  for (const deliveries of [[d, { ...d, id: 'other' }], [{ ...d, state: 'sent' }], [{ ...d, purpose: 'query' }], [{ ...d, callId: 'child' }], [d, { ...d, id: 'pending', state: 'queued' }]]) {
    const view = clientFixture([{ ...retryPanel, deliveries }]).render();
    assert.equal(button(view, '检查并重试本步骤'), undefined);
    assert.match(renderToStaticMarkup(view), /暂不能重试/);
  }
});

test('recheck reports fresh pending count and explicitly excludes model health', async () => {
  const updated = { ...retryPanel, deliveries: [...retryPanel.deliveries, { id: 'd2', state: 'sent' }] };
  const h = clientFixture([retryPanel], async () => ({ ok: true, json: async () => updated }));
  await button(h.render(), '重新检查工作状态').props.onClick();
  assert.match(renderToStaticMarkup(h.render()), /\d+:\d+.*已检查工作记录。团队仍暂停，仍有 2 项执行待核实。本次检查不测试模型服务/);
  assert.equal(h.requests.length, 1);
  assert.match(h.requests[0][0], /state\?/);
});

test('recovery facts are visible in the paused alert after a read-only inspection', async () => {
  const pausedSnapshot = { ...snapshot, paused: true, pauseReason: 'Unconfirmed in-flight module work', tasks: [], deliveries: [], requests: [] };
  const facts = { paused: true, reasons: [retryPanel.pauseReason], activeCalls: [{ id: 'call-a', status: 'running' }], unconfirmedDeliveries: [] };
  const h = clientFixture([pausedSnapshot], async url => url.includes('/action')
    ? { ok: true, json: async () => ({ ok: true, result: facts }) }
    : { ok: true, json: async () => pausedSnapshot });
  const inspect = button(h.render(), '查看恢复依据');
  assert.ok(inspect);
  await inspect.props.onClick();
  const html = renderToStaticMarkup(h.render());
  assert.match(html, /恢复依据 · 只读事实/);
  assert.match(html, /activeCalls/);
  assert.doesNotMatch(html, /private-account/);
  assert.equal(h.requests.at(-1)[0], '/plugins/slot-agents/action');
});

test('topics absorb later work; search covers sleeping and archived cards, opens exact dossier and preferences remain root scoped', async () => {
  const live = { ...snapshot, requests: [], deliveries: [], tasks: [
    { id: 'old', state: 'archived', title: '计划草案', memory: 'archived', topicId: 'old' },
    { id: 'cold', state: 'active', title: '最终文件 report.md', finished: true, memory: 'cold', topicId: 'old' },
    { id: 'active', state: 'active', title: '仍在进行', finished: false, memory: 'hot', topicId: 'active' },
    { id: 'follow', state: 'active', title: '补充条件', finished: true, memory: 'warm', topicId: 'active' },
    { id: 'settled', state: 'active', title: '报告', callIds: ['call-a'], finished: true, memory: 'warm' },
  ] };
  const h = clientFixture([live], async url => ({ ok: true, json: async () => url.includes('/state') ? live : { ok: true } }));
  const first = h.render(), html = renderToStaticMarkup(first);
  assert.match(html, /同话题另有 1 项工作/);
  assert.match(html, /2 个话题 · 3 项工作/);
  assert.doesNotMatch(html, /等待你确认|待你确认|份输出待接受|最终文件|计划草案/);
  assert.match(html, /最近工作/);
  assert.equal(nodes(first).filter(node => node.props?.['data-topic'] === 'active').length, 1);
  const oldPin = button(first, '固定');
  await oldPin.props.onClick();
  assert.match(h.requests[0][0], /task-preference$/);
  assert.deepEqual(JSON.parse(h.requests[0][1].body), { rootId: 'root', taskId: 'active', pinned: true });
  assert.match(h.requests[1][0], /state\?/);
  button(h.render(), '搜索所有工作 · 历史 2 条').props.onClick();
  const search = h.render();
  assert.match(renderToStaticMarkup(search), /已归档 · 只读/);
  nodes(search).find(node => node.props?.['aria-label'] === '搜索所有工作').props.onChange({ target: { value: '计划 REPORT' } });
  const filtered = h.render();
  assert.match(renderToStaticMarkup(filtered), /最终文件 report.md/);
  assert.doesNotMatch(renderToStaticMarkup(filtered), /已归档 · 只读/);
  const row = nodes(filtered).find(node => node.props?.className === 'sa-row' && renderToStaticMarkup(node).includes('report.md'));
  button(row, '任务详情').props.onClick();
  assert.equal(nodes(h.render()).find(node => node.type === TaskDetail).props.task.id, 'cold');
  h.render('other');
  await oldPin.props.onClick();
  assert.equal(h.requests.length, 2);
});

test('task detail one-click archive accepts pending outputs, archives, and removes the active task', async () => {
  const task = { id: 'task-active', title: 'Current user task', state: 'active', callIds: ['call-a'], instanceIds: [] };
  const live = { ...snapshot, tasks: [task], deliveries: [], requests: [] };
  let archived = false;
  const h = clientFixture([live], async (url, options) => {
    if (url.includes('/state')) return { ok: true, json: async () => archived ? { ...live, tasks: [] } : live };
    if (url.includes('/task-preview')) return { ok: true, json: async () => ({ taskId: task.id, fingerprint: 'f'.repeat(64),
      pendingOutputs: ['call-a', 'call-new'].map(callId => ({ callId, resultHash: 'a'.repeat(64) })) }) };
    if (url.includes('/task-confirm')) {
      assert.equal(JSON.parse(options.body).expectedHash, 'f'.repeat(64));
      archived = true;
      return { ok: true, json: async () => ({ ok: true, result: { taskId: task.id, archived: true, acceptedCallIds: ['call-a', 'call-new'] } }) };
    }
    return { ok: true, json: async () => ({}) };
  }, { window: { confirm: prompt => {
    assert.match(h.requests.at(-1)[0], /task-preview/);
    assert.match(prompt, /将接受 2 份内部输出/);
    assert.match(prompt, /call-new · a{12}/);
    return true;
  } } });
  const card = nodes(h.render()).find(node => node.props?.role === 'button' && String(node.props['aria-label']).includes('任务详情'));
  await card.props.onClick();
  const detail = nodes(h.render()).find(node => node.type === TaskDetail);
  assert.ok(detail, 'task card opens the detail view');
  await detail.props.onArchive(task.id);
  const calls = h.requests.map(([url]) => url);
  assert.ok(calls.some(url => url.includes('/task-preview')));
  assert.ok(calls.some(url => url.endsWith('/task-confirm')));
  assert.equal(calls.some(url => url.endsWith('/action')), false, 'one confirm command replaces the accept_output loop');
  assert.match(renderToStaticMarkup(h.render()), /任务已归档，同时接受了 2 份内部输出/);
  assert.doesNotMatch(renderToStaticMarkup(h.render()), /Current user task/);
});

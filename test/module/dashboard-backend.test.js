import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';
import { dashboardReadModel } from '../../src/dashboard/read-model.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { defaultRootModule } from '../../src/plugin.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

async function invoke(ctx, runtime, operation, { body, query = '' } = {}) {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  req.method = body ? 'POST' : 'GET'; req.url = `/plugins/slot-agents/${operation}?rootId=root&${query}`; req.headers = { 'content-type': 'application/json' };
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
  await moduleDashboardHandler(ctx, runtime, operation)(req, res);
  return res;
}
async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'dashboard-backend-'));
  assert.equal(resolve(workspace), workspace);
  const values = new Map(), key = 'b'.repeat(64);
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const agents = new Map();
  const make = async (options, existing) => {
    const agent = existing ?? { id: options.id, status: 'idle' }; agents.set(agent.id, agent);
    return { agent, async dispose() {} };
  };
  const adapter = { setupExisting: (agent, options) => make(options, agent), createRole: options => make(options), async followup() {}, async dispose() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace } } }; agents.set(agent.id, agent);
  const ctx = { on() { return () => {}; }, agents, get: () => ({ requestRejection: () => undefined }) };
  const runtime = new ModuleRuntime(ctx, { adapter, roots: { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key, anchor, module }) } });
  t.after(async () => { await runtime.dispose(); assert.ok(workspace.startsWith(join(tmpdir(), 'dashboard-backend-'))); await rm(workspace, { recursive: true, force: true }); });
  await runtime.initialize(agent, defaultRootModule());
  return { workspace, key, anchor, agents, ctx, runtime, root: runtime.root('root') };
}



test('storage preview, verification and migration work through the live isolated store', async t => {
  const h = await fixture(t);
  const stats = await invoke(h.ctx, h.runtime, 'storage-stats');
  assert.equal(stats.status, 200, JSON.stringify(stats.body));
  assert.ok(stats.body.revisions > 0 && stats.body.bytes > 0);
  const verify = await invoke(h.ctx, h.runtime, 'storage-verify', { body: { rootId: 'root' } });
  assert.equal(verify.status, 200, JSON.stringify(verify.body));
  const migrated = await invoke(h.ctx, h.runtime, 'storage-migrate', { body: {
    rootId: 'root', confirm: 'migrate', expectedHash: verify.body.fingerprint,
  } });
  assert.equal(migrated.status, 200, JSON.stringify(migrated.body));
  assert.equal(migrated.body.revisions, stats.body.revisions);
  assert.equal(migrated.body.generation, stats.body.generation);
});

test('real runtime exposes the task-confirm bridge instead of relying on a test stub', async t => {
  const h = await fixture(t);
  assert.equal(typeof h.runtime.confirmTask, 'function');
  const res = await invoke(h.ctx, h.runtime, 'task-confirm', { body: { rootId: 'root', taskId: 'unknown', expectedHash: 'a'.repeat(64) } });
  assert.equal(res.status, 400);
  assert.doesNotMatch(res.body.error, /confirmTask is not a function/);
});

test('asset quarantine moves an exact revision and records the human deletion', async t => {
  const h = await fixture(t);
  const entry = await h.root.library.put('modules', createSupervisedModuleSpec({ id: 'trash-me' }));
  const res = await invoke(h.ctx, h.runtime, 'asset-quarantine', { body: { rootId: 'root', kind: 'modules', id: entry.id, revision: entry.revision, hash: entry.hash, reason: 'test duplicate' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await assert.rejects(h.root.library.get('modules', entry.id, entry.revision), /Unknown|not found/i);
  assert.equal(h.root.record.assetDeletions.at(-1).ref.id, entry.id);
  assert.match(res.body.result.trashPath.replaceAll('\\', '/'), /\.trash\/module\/trash-me\//);
});

test('authenticated live root can read nested same-root instance/call but cannot manage nested or read another root', async t => {
  const h = await fixture(t);
  const instance = h.root.registry.instantiate({ ownerId: 'nested-supervisor', alias: 'nested', module: createSupervisedModuleSpec({ id: 'nested' }) });
  const call = h.root.registry.beginCall(instance.id, 'nested-supervisor', { objective: 'inspect nested' });
  assert.equal((await invoke(h.ctx, h.runtime, 'instance', { query: `instanceId=${instance.id}` })).body.instance.id, instance.id);
  assert.equal((await invoke(h.ctx, h.runtime, 'call', { query: `callId=${call.id}` })).body.call.id, call.id);
  assert.match((await invoke(h.ctx, h.runtime, 'instance', { query: 'instanceId=other-root-instance' })).body.error, /Unknown/);
  assert.match((await invoke(h.ctx, h.runtime, 'call', { query: 'callId=other-root-call' })).body.error, /Unknown/);
  const denied = await invoke(h.ctx, h.runtime, 'action', { body: { rootId: 'root', name: 'dispose_instance', args: { instanceId: instance.id } } });
  assert.equal(denied.status, 400); assert.match(denied.body.error, /ownership/);
  h.ctx.get = () => ({ requestRejection: () => 403 });
  assert.equal((await invoke(h.ctx, h.runtime, 'call', { query: `callId=${call.id}` })).status, 403);
  h.ctx.get = () => ({ requestRejection: () => undefined });
  h.agents.set('root', { id: 'root' });
  assert.match((await invoke(h.ctx, h.runtime, 'call', { query: `callId=${call.id}` })).body.error, /not live/);
});

function projectionFixture() {
  const rootAgent = { id: 'root', status: 'idle' }, worker = { id: 'worker', status: 'idle' };
  const coordinator = { id: 'root', row: { agent: rootAgent }, busy: false };
  const member = { id: 'worker', rootId: 'root', row: { agent: worker }, busy: true, assignment: { callId: 'call', taskId: 'ledger-task', purpose: 'execute', token: 'SECRET' } };
  const root = { id: 'root', agent: rootAgent, coordinator, record: {
    rootProvisionerId: 'worker', moduleCalls: [{ id: 'call', taskId: 'ledger-task' }],
    sessions: [{ id: 'worker', role: 'Agent', instanceId: 'instance', callId: 'call' }, { id: 'old', role: 'Agent', callId: 'ended' }],
    deliveries: [{ id: 'delivery', sessionId: 'orphan-history', state: 'cancelled', callId: 'ended', assignment: { instanceId: 'instance' }, envelope: { payload: 'SECRET' } }],
    requests: [{ id: 'request', from: 'worker', to: 'root', status: 'open', reason: 'help', assignment: { callId: 'call', taskId: 'ledger-task', lease: 'SECRET', token: 'SECRET' } }], secret: 'SECRET' } };
  const summary = { rootId: 'root', enabled: true, tasks: [{ id: 'group', state: 'active', callIds: ['call'], text: 'SECRET' }],
    calls: [{ id: 'call', ownerId: 'root', instanceId: 'instance', parentCallId: null, status: 'running', inputs: 'SECRET' }],
    instances: [{ id: 'instance', ownerId: 'root', status: 'creating', alias: 'team', definition: 'SECRET' }],
    sessions: [{ id: 'worker', role: 'Agent' }], secret: 'SECRET' };
  const runtime = { members: new Map([['worker', member]]), status: () => summary, adapter: { async contextUsage() { return { usedTokens: 25, contextWindow: 100, percent: 999, transcript: 'SECRET' }; } } };
  return { ctx: { agents: new Map([['root', rootAgent], ['worker', worker]]) }, runtime, root, member, summary };
}

test('read model is allowlisted, links task groups/calls/ledger and distinguishes live busy, idle, stale and historical sessions', async () => {
  const h = projectionFixture();
  const state = await dashboardReadModel(h.ctx, h.runtime, h.root);
  assert.equal(JSON.stringify(state).includes('SECRET'), false);
  assert.equal(state.requests[0].reason, 'help'); assert.equal(state.requests[0].canResolve, true);
  assert.equal(state.instances[0].canRetryInstantiation, true);
  assert.equal(state.calls[0].taskId, 'ledger-task'); assert.deepEqual(state.calls[0].taskGroupIds, ['group']);
  const byId = new Map(state.sessions.map(session => [session.id, session]));
  assert.equal(byId.get('root').live, true); assert.equal(byId.get('root').available, true);
  assert.equal(byId.get('root').sessionState, 'ready'); assert.match(byId.get('root').stateReason, /可立即接收交接/);
  assert.equal(byId.get('worker').busy, true); assert.equal(byId.get('worker').available, false);
  assert.equal(byId.get('worker').sessionState, 'working'); assert.match(byId.get('worker').stateReason, /正在处理/);
  assert.deepEqual(byId.get('worker').contextUsage, { usedTokens: 25, contextWindow: 100, percent: 25 });
  for (const id of ['old', 'orphan-history']) {
    assert.equal(byId.get(id).live, false); assert.equal(byId.get(id).historical, true);
    assert.equal(byId.get(id).status, null); assert.equal(byId.get(id).busy, null); assert.equal(byId.get(id).available, false); assert.equal(byId.get(id).contextUsage, null);
    assert.equal(byId.get(id).sessionState, 'offline'); assert.match(byId.get(id).stateReason, /历史引用/);
  }
  h.ctx.agents.set('worker', { id: 'worker', status: 'idle' });
  const stale = await dashboardReadModel(h.ctx, h.runtime, h.root);
  assert.equal(stale.sessions.find(item => item.id === 'worker').live, false);
  assert.equal(stale.sessions.find(item => item.id === 'worker').sessionState, 'offline');
  assert.equal(h.root.record.sessions.length, 2, 'projection does not mutate historical records');
});

test('task cards add only the working-set fields, never replacing membership with topic links', async () => {
  const h = projectionFixture();
  h.summary.tasks.push({ id: 'past', state: 'archived', callIds: [] });
  h.root.context = {
    active: () => [{ id: 'group', memory: 'cold', attention: false, finished: true, title: 'Latest report', topicId: 'past',
      lastActivityAt: 123, pinned: false, summary: 'SECRET', callIds: ['wrong'] }],
    history: () => [{ id: 'past', memory: 'archived', title: 'Original plan', topicId: 'past', state: 'active', transcript: 'SECRET' }],
  };
  const state = await dashboardReadModel(h.ctx, h.runtime, h.root);
  const [cold, archived] = state.tasks;
  assert.deepEqual(cold.callIds, ['call']); assert.deepEqual(state.calls[0].taskGroupIds, ['group']);
  assert.deepEqual([cold.memory, cold.title, cold.topicId, cold.lastActivityAt, cold.finished, cold.attention, cold.pinned],
    ['cold', 'Latest report', 'past', 123, true, false, false]);
  assert.deepEqual([archived.title, archived.state, archived.memory], ['Original plan', 'archived', 'archived']);
  assert.doesNotMatch(JSON.stringify(state), /SECRET/);
});

test('read model indexes shared queue ownership, pending deliveries and request permissions per snapshot', async () => {
  const h = projectionFixture();
  const ids = ['shared', 'held', 'archived', 'unowned'];
  h.summary.instances[0].queuedCallIds = ids;
  h.summary.calls = ids.map(id => ({ id, instanceId: 'instance', status: 'queued' }));
  h.summary.tasks = [
    { id: 'paused', state: 'active', callIds: ['shared', 'held'], control: { pausedAt: 5 } },
    { id: 'old', state: 'archived', callIds: ['archived', 'held'] },
    { id: 'live', state: 'active', callIds: ['shared'] },
    { id: 'cancelled', state: 'active', callIds: ['held'], control: { cancelledAt: 2 } },
  ];
  let scans = 0;
  h.root.context = { forCall() { scans++; return []; } };
  h.member.busy = false; h.member.assignment = null;
  h.root.record.deliveries.push(
    { id: 'a', state: 'queued', sessionId: 'worker', assignment: { instanceId: 'instance' } },
    { id: 'b', state: 'unconfirmed', sessionId: 'worker', assignment: { targetInstanceId: 'instance' } },
  );
  h.root.record.requests[0].assignment.callId = 'shared';
  const state = await dashboardReadModel(h.ctx, h.runtime, h.root);
  assert.equal(scans, 0, 'no live task scan per queued call');
  assert.deepEqual(state.calls.map(row => row.queuePosition), [1, 2, 3, 4]);
  assert.deepEqual(state.calls.map(row => row.taskGroupIds), [['paused', 'live'], ['paused', 'old', 'cancelled'], ['old'], []]);
  assert.deepEqual(state.tasks.map(row => row.heldCallIds), [['held'], ['held'], [], ['held']]);
  assert.match(state.sessions.find(row => row.id === 'worker').stateReason, /2 个排队/);
  assert.equal(state.instances[0].canRetryInstantiation, false);
  assert.equal(state.requests[0].canResolve, true);
  assert.doesNotMatch(JSON.stringify(state), /SECRET/);
});

test('session state separates draining, blocked, queued and unknown work', async () => {
  const h = projectionFixture();
  const read = async id => (await dashboardReadModel(h.ctx, h.runtime, h.root)).sessions.find(session => session.id === id);
  assert.equal((await read('worker')).sessionState, 'working');

  h.summary.paused = true;
  assert.equal((await read('worker')).sessionState, 'draining');
  assert.match((await read('worker')).stateReason, /根已暂停/);
  h.member.busy = false; h.member.assignment = null;
  assert.equal((await read('worker')).sessionState, 'blocked');
  assert.match((await read('worker')).stateReason, /根已暂停/);
  assert.equal((await read('root')).sessionState, 'blocked');
  assert.match((await read('root')).stateReason, /根已暂停/);

  h.summary.paused = false; h.summary.enabled = false;
  assert.equal((await read('worker')).sessionState, 'blocked');
  assert.match((await read('worker')).stateReason, /根已禁用/);
  h.summary.enabled = true;

  h.root.record.deliveries.push({ id: 'queued', sessionId: 'worker', state: 'queued', callId: 'call', assignment: { instanceId: 'instance' } });
  assert.equal((await read('worker')).sessionState, 'queued');
  assert.match((await read('worker')).stateReason, /1 个排队/);

  h.root.record.deliveries = h.root.record.deliveries.filter(delivery => delivery.id !== 'queued');
  h.summary.calls[0].status = 'paused';
  assert.equal((await read('worker')).sessionState, 'blocked');
  assert.match((await read('worker')).stateReason, /所属调用已暂停/);

  h.summary.calls[0].status = 'running';
  h.runtime.members.get('worker').row.agent.status = undefined;
  assert.equal((await read('worker')).sessionState, 'unknown');
  assert.match((await read('worker')).stateReason, /宿主状态不可用/);
});

test('telemetry missing, malformed, rejected or hanging is unknown and cannot block state', async () => {
  const h = projectionFixture();
  for (const get of [undefined, () => null, () => ({ usedTokens: 3, contextWindow: 0 }), () => { throw new Error('optional service down'); }, () => Promise.reject(new Error('failure')), () => new Promise(() => {})]) {
    h.runtime.adapter.contextUsage = get;
    const state = await dashboardReadModel(h.ctx, h.runtime, h.root);
    assert.equal(state.sessions.find(item => item.id === 'worker').contextUsage, null);
  }
});

test('management hints are conservative and follow runtime pending/owner/request checks', async () => {
  const h = projectionFixture();
  h.root.record.deliveries.push({ id: 'pending', state: 'queued', sessionId: 'worker', assignment: { targetInstanceId: 'instance' } });
  let state = await dashboardReadModel(h.ctx, h.runtime, h.root);
  assert.equal(state.instances[0].canRetryInstantiation, false);
  h.root.record.deliveries.pop(); h.summary.instances[0].ownerId = 'nested-owner';
  assert.equal((await dashboardReadModel(h.ctx, h.runtime, h.root)).instances[0].canRetryInstantiation, false);
  for (const change of [() => { h.summary.calls[0].status = 'cancel-requested'; }, () => { h.summary.calls[0].status = 'succeeded'; }, () => { h.summary.calls = []; }, () => { h.root.record.requests[0].to = 'other'; }]) {
    change(); state = await dashboardReadModel(h.ctx, h.runtime, h.root); assert.equal(state.requests[0].canResolve, false);
  }
});

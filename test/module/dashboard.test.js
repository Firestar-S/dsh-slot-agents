import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { moduleDashboardHandler, installModuleDashboard } from '../../src/dashboard/module-server.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { requestStorage, storageSize } from '../../src/dashboard/storage-model.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { defaultRootModule } from '../../src/plugin.js';
import { defaultToolRegistry } from '../../src/core/tool-registry.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function fixture() {
  const agent = { id: 'root', session: { header: { title: 'Native team' } } };
  const coordinator = { role: 'Coordinator', row: { agent } };
  const seen = [];
  const root = { id: 'root', agent, coordinator, record: { requests: [], deliveries: [] },
    registry: { inspect(id, owner) { assert.equal(owner, undefined); return { id, bindings: { protocol: 'I2C' } }; }, callRecord(id, owner) { assert.equal(owner, undefined); return { id, result: { outputs: { answer: { kind: 'inline', value: 'observed' } }, evidence: ['real'] } }; } },
  };
  const runtime = { roots: new Map([['root', root]]), root(id) { assert.equal(id, 'root'); return root; }, isRoleSession: () => false,
    status() { return { rootId: 'root', instances: [], calls: [], sessions: [], enabled: true }; },
    async serial(id, fn) { seen.push('serial'); assert.equal(id, 'root'); return fn(); },
    authorized(_root, member, name, exec) { seen.push('authorized'); return member === coordinator && exec.agent === agent && exec.name === name; },
    async executeTool(_root, member, name, args) { assert.equal(member, coordinator); seen.push(['execute', name, args]); return { instanceId: 'new' }; },
    async save() { seen.push('save'); }, async kick() { seen.push('kick'); },
    async renameMember(_root, memberId, displayName) { seen.push(['renameMember', memberId, displayName]); return { memberId, displayName }; },
    async setUserPaused(root, paused) { seen.push(['userPaused', paused]); root.record.userPaused = paused === true; return { userPaused: root.record.userPaused, paused: false }; },
  };
  let rejection;
  const ctx = { agents: { get: id => id === 'root' ? agent : undefined }, get: () => ({ requestRejection: () => rejection }) };
  const invoke = async (operation, { method = 'GET', body, query = '', contentType = 'application/json', options, peer } = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
    req.method = method; req.url = `/plugins/slot-agents/${operation}?rootId=root&${query}`; req.headers = { 'content-type': contentType };
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(text) { this.body = JSON.parse(text); } };
    await moduleDashboardHandler(ctx, runtime, operation, options)(req, res, peer);
    return res;
  };
  return { ctx, runtime, root, agent, seen, invoke, reject(value) { rejection = value; } };
}

test('busy writer keeps the view discoverable but exposes no writable root', async () => {
  const h = fixture();
  const recovery = { sessionId: 'held', role: 'Supervisor', tasks: [], sessions: [] };
  const options = { restoreRoot: async () => { throw Object.assign(Error('busy'), { code: 'ROLE_WRITER_BUSY', recovery }); } };
  const setup = await h.invoke('setup', { options });
  assert.equal(setup.body.loaded, false);
  assert.equal(setup.body.recoveryRequired, true);
  assert.deepEqual((await h.invoke('state', { options })).body, { rootId: 'root', recovery });
  assert.equal((await h.invoke('action', { options, method: 'POST', body: { rootId: 'root', name: 'noop' } })).status, 409);
  assert.deepEqual(h.seen, []);
});

test('DSH 0.3 WebServer admission passes the owner Peer without Connection.requestRejection', async () => {
  const h = fixture();
  h.ctx.get = () => ({ admit() { throw new Error('WebServer performs admission before the handler'); } });
  const owner = await h.invoke('state', { peer: { principal: { kind: 'owner' } } });
  assert.equal(owner.status, 200);
  assert.equal((await h.invoke('state', { peer: { principal: { kind: 'other' } } })).status, 403);
  assert.equal((await h.invoke('state')).status, 403, 'a new-style Connection without a Peer is refused');
});

test('setup reports a pending root session while the host is still resuming its Agent', async () => {
  const h = fixture();
  h.ctx.agents.get = () => undefined;
  const res = await h.invoke('setup');
  assert.equal(res.status, 409);
  assert.deepEqual(res.body, { error: 'Root session is still loading', code: 'ROOT_SESSION_PENDING' });
});

test('task preferences are owner-only validated POSTs, scoped to one live root without confirmation or dispatch', async () => {
  const h = fixture();
  const send = (fields, kind = 'owner') => h.invoke('task-preference', { method: 'POST', peer: { principal: { kind } },
    body: { rootId: 'root', taskId: 'work', ...fields } });
  h.runtime.setTaskPreference = async (id, fields, actor) => {
    assert.equal(id, 'root'); assert.equal(actor, h.agent);
    h.seen.push(fields); return fields;
  };
  assert.equal((await h.invoke('task-preference')).status, 405);
  assert.equal((await send({ pinned: false }, 'guest')).status, 403);
  for (const fields of [{}, { pinned: 0 }, { pinned: true, taskId: ' ' }, { topicId: ' ' }, { topicId: true }, { pinned: true, acceptance: 'accepted' }]) {
    assert.equal((await send(fields)).status, 400);
  }
  assert.deepEqual(h.seen, []);
  for (const fields of [{ pinned: false }, { topicId: 'archive' }, { topicId: 'work' }]) {
    const response = await send(fields);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.result, { taskId: 'work', ...fields });
  }
  assert.equal(h.seen.length, 3);
});

test('routes require authenticated same-origin connection and correct method/content type', async () => {
  const h = fixture(); h.reject(403);
  assert.equal((await h.invoke('state')).status, 403);
  h.reject(undefined);
  assert.equal((await h.invoke('action')).status, 405);
  assert.equal((await h.invoke('action', { method: 'POST', contentType: 'text/plain', body: {} })).status, 415);
  assert.equal((await h.invoke('action', { method: 'POST', body: { rootId: 'root', name: 'inspect_instance', dangerous: true } })).status, 400);
  assert.equal((await h.invoke('action', { method: 'POST', body: '{bad json' })).status, 400);
});


test('storage routes bind human confirmation to the current root preview and only expose statistics', async () => {
  const h = fixture(), actions = [];
  const data = { ok: true, bytes: 2048, files: 3, revisions: 2, contentBytes: 100, unusedBytes: 42, unusedFiles: 1, generation: 3 };
  h.agent.status = 'idle';
  h.root.store = { store: { async storageMaintenance(action) { actions.push(action); return { ...data, privatePath: 'hidden' }; } } };
  const post = (action, fields = {}) => h.invoke(`storage-${action}`, { method: 'POST', body: { rootId: 'root', ...fields } });
  h.reject(403);
  assert.equal((await h.invoke('storage-stats')).status, 403);
  h.reject(undefined);
  assert.equal((await h.invoke('storage-stats', { query: 'path=/tmp' })).status, 400);
  assert.equal((await post('verify', { action: 'clean' })).status, 400);
  assert.equal((await post('verify')).status, 200);
  const { fingerprint, ...stats } = (await h.invoke('storage-stats')).body;
  assert.deepEqual(stats, data);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  for (const action of ['migrate', 'clean']) {
    const approval = { confirm: action, expectedHash: fingerprint };
    assert.equal((await h.invoke(`storage-${action}`)).status, 405);
    for (const invalid of [{}, { ...approval, confirm: true }, { ...approval, confirm: 'other' }, { ...approval, path: '/tmp' }, { ...approval, expectedHash: 'bad' }]) {
      assert.equal((await post(action, invalid)).status, 400);
    }
    h.agent.status = 'busy';
    assert.equal((await post(action, approval)).status, 400);
    h.agent.status = 'idle';
    data.generation++;
    assert.equal((await post(action, approval)).status, 400);
    data.generation--;
    assert.equal(actions.includes(action), false);
    assert.equal((await post(action, approval)).status, 200);
    assert.deepEqual(actions.slice(-2), ['stats', action]);
  }
  data.unusedFiles = data.unusedBytes = 0;
  const empty = (await h.invoke('storage-stats')).body;
  assert.equal((await post('clean', { confirm: 'clean', expectedHash: empty.fingerprint })).status, 400);
  assert.equal(actions.filter(action => action === 'clean').length, 1);
});

test('storage client fails closed without explicit approval and never sends file paths', async () => {
  const requests = [], request = (...args) => requests.push(args);
  const preview = { unusedFiles: 1, unusedBytes: 1536, revisions: 2, fingerprint: 'a'.repeat(64) };
  assert.equal(storageSize(1536), '1.5 KiB');
  await requestStorage(request, 'a b', 'stats');
  await requestStorage(request, 'a b', 'verify');
  assert.deepEqual(requests.splice(0), [['/storage-stats?rootId=a%20b'], ['/storage-verify', { rootId: 'a b' }]]);
  for (const action of ['migrate', 'clean']) {
    await assert.rejects(requestStorage(request, 'root', action, preview, {}), /人工确认/);
    assert.equal(await requestStorage(request, 'root', action, preview, { confirm: () => false }), null);
    assert.equal(requests.length, 0);
    await requestStorage(request, 'root', action, preview, { confirm(text) {
      assert.match(text, action === 'clean' ? /永久删除 1 个无引用/ : /迁移.*2 个版本/);
      return true;
    } });
    assert.deepEqual(requests.pop(), [`/storage-${action}`, { rootId: 'root', confirm: action, expectedHash: preview.fingerprint }]);
  }
});

test('setup reports whether the session selected the slot-agents preset', async () => {
  const h = fixture();
  assert.equal((await h.invoke('setup', { options: { slotAgentsPreset: () => true } })).body.slotAgents, true);
  assert.equal((await h.invoke('setup', { options: { slotAgentsPreset: () => false } })).body.slotAgents, false);
  assert.equal((await h.invoke('setup')).body.slotAgents, false);
});
test('human pause and continue toggle the user soft brake without touching fault pause', async () => {
  const h = fixture();
  const paused = await h.invoke('pause', { method: 'POST', body: { rootId: 'root' } });
  assert.equal(paused.status, 200);
  assert.equal(paused.body.result.userPaused, true);
  assert.equal(h.root.record.userPaused, true);
  const resumed = await h.invoke('continue', { method: 'POST', body: { rootId: 'root' } });
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.result.userPaused, false);
  assert.equal(h.root.record.userPaused, false);
  assert.equal(h.seen.includes('kick'), true, 'continue kicks queued work');
  assert.equal((await h.invoke('pause', { method: 'GET' })).status, 405);
});

test('native roots/state and structured call detail expose outputs without legacy model', async () => {
  const h = fixture();
  assert.deepEqual((await h.invoke('roots')).body, { roots: [{ rootId: 'root', title: 'Native team' }] });
  const state = await h.invoke('state');
  assert.equal(state.status, 200); assert.deepEqual(state.body.calls, []);
  const call = await h.invoke('call', { query: 'callId=call-one&limit=20' });
  assert.equal(call.status, 200);
  assert.equal(call.body.call.result.outputs.answer.value, 'observed');
  assert.equal(call.body.page.content.length, 20);
  assert.equal(call.body.page.nextOffset, 20);
  const next = await h.invoke('call', { query: 'callId=call-one&offset=20&limit=8000' });
  assert.equal(next.body.page.nextOffset, null);
  assert.equal((await h.invoke('instance', { query: 'instanceId=one' })).body.instance.id, 'one');
});

test('dashboard actions reuse exact Coordinator authorization, serial execution, save and kick', async () => {
  const h = fixture();
  const result = await h.invoke('action', { method: 'POST', body: { rootId: 'root', name: 'pause_call', args: { callId: 'one' } } });
  assert.equal(result.status, 200);
  assert.deepEqual(h.seen, ['serial', 'authorized', ['execute', 'pause_call', { callId: 'one' }], 'save', 'kick']);
  for (const name of ['call_module', 'instantiate_module', 'draft_asset', 'ask_secretary', 'submit_review', 'fulfill_provision', 'bash', 'approve', 'flow_confirm']) {
    assert.equal((await h.invoke('action', { method: 'POST', body: { rootId: 'root', name, args: {} } })).status, 400);
  }
  h.runtime.authorized = () => false;
  const denied = await h.invoke('action', { method: 'POST', body: { rootId: 'root', name: 'pause_call', args: { callId: 'one' } } });
  assert.equal(denied.status, 400); assert.match(denied.body.error, /Unauthorized/);
  h.root.coordinator.row.agent = { id: 'root' };
  assert.match((await h.invoke('state')).body.error, /not live/);
});

test('task archive preview is read-only and confirm uses exact runtime maintenance API outside server serial', async () => {
  const h = fixture(), calls = [], hash = 'a'.repeat(64);
  h.runtime.taskArchivePreview = async (rootId, taskId) => { calls.push(['preview', rootId, taskId]); return { taskId, fingerprint: hash, removedCount: 12 }; };
  h.runtime.archiveTask = async (rootId, args, actor) => { assert.equal(actor, h.agent); calls.push(['archive', rootId, args]); return { taskId: args.taskId, state: 'archived' }; };
  const preview = await h.invoke('task-preview', { query: 'taskId=user-task' });
  assert.equal(preview.status, 200); assert.equal(preview.body.fingerprint, hash);
  assert.deepEqual(calls, [['preview', 'root', 'user-task']]);
  assert.equal((await h.invoke('task-archive', { query: `taskId=user-task&expectedHash=${hash}` })).status, 405);
  const confirmed = await h.invoke('task-archive', { method: 'POST', body: { rootId: 'root', taskId: 'user-task', expectedHash: hash } });
  assert.equal(confirmed.status, 200); assert.equal(confirmed.body.result.state, 'archived');
  assert.deepEqual(calls[1], ['archive', 'root', { taskId: 'user-task', expectedHash: hash }]);
  assert.deepEqual(h.seen, [], 'runtime owns serial and maintenance; server does not double lock, kick or mutate model context');
  assert.equal((await h.invoke('action', { method: 'POST', body: { rootId: 'root', name: 'task-archive', args: {} } })).status, 400);
});

test('task confirm is one POST that delegates to runtime.confirmTask', async () => {
  const h = fixture(), calls = [], hash = 'a'.repeat(64);
  h.runtime.confirmTask = async (rootId, args, actor) => {
    assert.equal(actor, h.agent); calls.push(['confirm', rootId, args]);
    return { taskId: args.taskId, archived: true, acceptedCallIds: ['call-a'] };
  };
  assert.equal((await h.invoke('task-confirm', { query: `taskId=user-task&expectedHash=${hash}` })).status, 405);
  const confirmed = await h.invoke('task-confirm', { method: 'POST', body: { rootId: 'root', taskId: 'user-task', expectedHash: hash } });
  assert.equal(confirmed.status, 200);
  assert.deepEqual(confirmed.body.result.acceptedCallIds, ['call-a']);
  assert.deepEqual(calls, [['confirm', 'root', { taskId: 'user-task', expectedHash: hash }]]);
  for (const body of [{ rootId: 'root', taskId: 't' }, { rootId: 'root', taskId: 't', expectedHash: 'bad' },
    { rootId: 'root', taskId: 't', expectedHash: hash, confirmedByModel: true }]) {
    assert.equal((await h.invoke('task-confirm', { method: 'POST', body })).status, 400);
  }
});
test('task archive rejects auth, stale root, extra fields and invalid fingerprints and preserves runtime conflicts', async () => {
  const h = fixture(), calls = [], hash = 'a'.repeat(64);
  h.runtime.taskArchivePreview = async () => { calls.push('preview'); return {}; };
  h.runtime.archiveTask = async () => { calls.push('archive'); const error = new Error('Coordinator is busy'); error.status = 409; throw error; };
  h.reject(403);
  assert.equal((await h.invoke('task-preview', { query: 'taskId=t' })).status, 403);
  assert.equal((await h.invoke('task-archive', { method: 'POST', body: { rootId: 'root', taskId: 't', expectedHash: hash } })).status, 403);
  h.reject(undefined);
  for (const body of [{ rootId: 'root', taskId: 't' }, { rootId: 'root', taskId: 't', expectedHash: 'bad' }, { rootId: 'root', taskId: 't', expectedHash: hash, confirmedByModel: true }]) assert.equal((await h.invoke('task-archive', { method: 'POST', body })).status, 400);
  assert.equal((await h.invoke('task-preview', { query: 'taskId=t&expectedHash=x' })).status, 400);
  assert.deepEqual(calls, []);
  const busy = await h.invoke('task-archive', { method: 'POST', body: { rootId: 'root', taskId: 't', expectedHash: hash } });
  assert.equal(busy.status, 409); assert.match(busy.body.error, /busy/);
  h.root.coordinator.row.agent = { id: 'root' };
  assert.match((await h.invoke('task-preview', { query: 'taskId=t' })).body.error, /not live/);
  assert.deepEqual(calls, ['archive']);
});

test('native asset cards and pinned paginated definitions retain coverage and hash requirements', async () => {
  const h = fixture();
  const ref = { id: 'doc', revision: 2, hash: 'a'.repeat(64) };
  h.root.library = {
    async list() { return this.search('documents', { query: 'lookup' }); },
    async get() { return { ...ref, body: { title: 'Doc', description: '', tags: [] } }; },
    async latest() { return this.get(); },
    async search(kind, args) { assert.equal(kind, 'documents'); assert.equal(args.query, 'lookup'); return { entries: [{ ...ref, body: { title: 'Doc', description: '', tags: [] } }], errors: [{ message: 'other corrupt' }], coverage: { complete: false } }; },
    async resolve(kind, selected) { assert.equal(kind, 'documents'); assert.deepEqual(selected, ref); return { ...ref, body: { text: '😀'.repeat(30) } }; },
  };
  const list = await h.invoke('assets', { query: 'kind=documents&query=lookup' });
  assert.equal(list.status, 200); assert.equal(list.body.coverage.complete, false); assert.equal(list.body.entries[0].id, 'doc');
  const read = await h.invoke('asset', { query: `kind=documents&id=doc&revision=2&hash=${ref.hash}&limit=15` });
  assert.equal(read.status, 200); assert.equal(Array.from(read.body.page.content).length, 15);
  assert.equal((await h.invoke('asset', { query: 'id=doc&revision=2' })).status, 400);
});

test('tool catalog filters privileged tools and does not grant discovered candidates', async () => {
  const h = fixture();
  h.runtime.toolRegistry = defaultToolRegistry;
  h.runtime.adapter = { discoverHostTools: () => [{ name: 'project_lookup', parameters: { secret: true } }, { name: 'submit_review' }] };
  const res = await h.invoke('tool-catalog');
  assert.equal(res.status, 200);
  assert.equal(res.body.entries.find(item => item.name === 'project_lookup').registered, false);
  assert.ok(!JSON.stringify(res.body).includes('secret'));
  assert.ok(!res.body.entries.some(item => item.name === 'submit_review'));
});

test('route registration uses native operations, and teardown remains scoped', () => {
  const h = fixture(), paths = [], disposers = [];
  h.ctx.inject = (services, fn) => {
    assert.deepEqual(services, ['webServer', 'connection']);
    fn({ ...h.ctx, effect(fn) { disposers.push(fn()); }, webServer: { register(route) { paths.push(route.path); return () => {}; } } });
  };
  installModuleDashboard(h.ctx, h.runtime);
  assert.equal(paths.includes('/plugins/slot-agents/action'), true);
  assert.equal(paths.includes('/plugins/slot-agents/validation-arm'), false);
  assert.ok(paths.includes('/plugins/slot-agents/tool-catalog'));
  assert.ok(paths.includes('/plugins/slot-agents/reconnect-worker'));
  assert.ok(paths.includes('/plugins/slot-agents/retry-preview'));
  assert.ok(paths.includes('/plugins/slot-agents/retry-confirm'));
  assert.ok(paths.includes('/plugins/slot-agents/task-preference'));
  for (const operation of ['permissions', 'grant', 'revoke']) assert.ok(paths.includes(`/plugins/slot-agents/position-${operation}`));
  for (const operation of ['document', 'document-draft']) assert.ok(paths.includes(`/plugins/slot-agents/${operation}`));
  assert.equal(paths.length, 49);
  for (const action of ['preview', 'confirm']) assert.ok(paths.includes(`/plugins/slot-agents/recovery-${action}`));
  for (const action of ['stats', 'verify', 'migrate', 'clean']) assert.ok(paths.includes(`/plugins/slot-agents/storage-${action}`));
  for (const operation of ['member-name', 'drafts', 'draft', 'publish', 'discard', 'task-preview', 'task-archive', 'task-confirm', 'asset-quarantine', 'task-pause', 'task-resume', 'task-cancel-preview', 'task-cancel', 'dossier', 'dossier-export', 'recovery-call', 'module-interface', 'pause', 'continue']) assert.equal(paths.includes(`/plugins/slot-agents/${operation}`), true);
  assert.equal(disposers.every(value => typeof value === 'function'), true);
});

test('member-name route requires POST fields and state projects a persisted displayName', async () => {
  const h = fixture();
  assert.equal((await h.invoke('member-name')).status, 405);
  assert.equal((await h.invoke('member-name', { method: 'POST', body: { rootId: 'root', memberId: 'member-1' } })).status, 400);
  assert.equal((await h.invoke('member-name', { method: 'POST', body: { rootId: 'root', memberId: 'member-1', displayName: 'x', extra: true } })).status, 400);
  const renamed = await h.invoke('member-name', { method: 'POST', body: { rootId: 'root', memberId: 'member-1', displayName: 'porter-1' } });
  assert.equal(renamed.status, 200);
  assert.deepEqual(renamed.body.result, { memberId: 'member-1', displayName: 'porter-1' });
  assert.deepEqual(h.seen.find(item => Array.isArray(item) && item[0] === 'renameMember'), ['renameMember', 'member-1', 'porter-1']);
  h.root.record.sessions = [{ id: 'member-1', role: 'Agent', instanceId: 'instance', position: 'worker', displayName: 'porter-1' }];
  const state = await h.invoke('state');
  assert.equal(state.status, 200);
  assert.equal(state.body.sessions.find(session => session.id === 'member-1')?.displayName, 'porter-1');
});

test('draft reads cannot publish and explicit idle human POST passes exact identity to host publisher', async () => {
  const h = fixture();
  const hash = 'e'.repeat(64), calls = [];
  h.agent.status = 'idle';
  h.root.record.assetDrafts = [{ id: 'draft-one', kind: 'modules', definition: { id: 'example' }, contentHash: hash, createdAt: 1 }];
  h.root.authoring = { async preview(id) { calls.push(['preview', id]); return { draftId: id, contentHash: hash, valid: true }; } };
  h.runtime.publishApprovedAsset = async (root, args, actor) => { assert.equal(root, h.root); assert.equal(actor, h.agent); calls.push(['publish', args]); return { id: 'example', revision: 1, hash: 'f'.repeat(64) }; };
  const list = await h.invoke('drafts');
  assert.equal(list.status, 200); assert.equal(list.body.drafts[0].contentHash, hash);
  const preview = await h.invoke('draft', { query: 'draftId=draft-one' });
  assert.equal(preview.status, 200);
  assert.deepEqual(calls, [['preview', 'draft-one']]);
  assert.equal((await h.invoke('publish', { query: `draftId=draft-one&expectedHash=${hash}` })).status, 405);
  assert.equal(calls.length, 1);
  const publish = await h.invoke('publish', { method: 'POST', body: { rootId: 'root', draftId: 'draft-one', expectedHash: hash } });
  assert.equal(publish.status, 200); assert.equal(publish.body.result.revision, 1);
  assert.deepEqual(calls[1], ['publish', { rootId: 'root', draftId: 'draft-one', expectedHash: hash }]);
  assert.equal(h.seen.includes('kick'), false);
  h.agent.status = 'running';
  assert.match((await h.invoke('publish', { method: 'POST', body: { rootId: 'root', draftId: 'draft-one', expectedHash: hash } })).body.error, /Coordinator turn/);
  assert.equal(calls.length, 2);
});

test('actual runtime serial queue completes dashboard action before separately serialized kick', { timeout: 5000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'module-dashboard-serial-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'module-dashboard-serial-')), true);
  const values = new Map();
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const key = 'b'.repeat(64);
  const make = async (options, existing) => ({ agent: existing ?? { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (agent, options) => make(options, agent), createRole: options => make(options), async followup() {}, async dispose() {} };
  const agent = { id: 'root', session: { header: { cwd: workspace } } };
  const ctx = { on() { return () => {}; }, agents: { get: id => id === agent.id ? agent : undefined }, get: () => ({ requestRejection: () => undefined }) };
  const runtime = new ModuleRuntime(ctx, { adapter, roots: { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key, anchor, module }) } });
  t.after(async () => {
    // A regression must fail the node:test deadline, not hang this cleanup behind
    // the same self-waiting serial queue that the test is intended to detect.
    if (runtime.queues.size === 0) await runtime.dispose();
    else for (const root of runtime.roots.values()) await root.store.close();
    await rm(workspace, { recursive: true, force: true });
  });
  await runtime.initialize(agent, defaultRootModule());
  const req = Readable.from([Buffer.from(JSON.stringify({ rootId: 'root', name: 'inspect_recovery', args: {} }))]);
  req.method = 'POST'; req.url = '/plugins/slot-agents/action'; req.headers = { 'content-type': 'application/json' };
  const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(value); } };
  await moduleDashboardHandler(ctx, runtime, 'action')(req, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.result.rootId, 'root');
  assert.equal(runtime.queues.size, 0);
  assert.equal(runtime.root('root').record.paused, false);
});

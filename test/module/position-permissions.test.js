import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { conversation } from '../support/conversation.js';
import { MODULE_TOOL_CONTRACTS } from '../../src/module/role-contracts.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';
import { PositionPermissions, positionGrantDomain } from '../../src/runtime/position-permissions.js';

const full = 'danger-full-access';
const exact = ({ id, revision, hash }) => ({ id, revision, hash });
const owner = { principal: { kind: 'owner' }, interactions: 'answer' };

async function setup(t) {
  const c = await conversation(t, { seed: false });
  const { runtime, agent, workspace, library } = c;
  const ctx = runtime.ctx;
  agent.session.mode = 'workspace-write';
  ctx.permissionPresets = { current: session => session.mode, resolve: sandbox => ({ sandbox }) };
  const get = ctx.get;
  ctx.get = name => name === 'sandboxPolicy' ? { resolve: ({ session }) => ({ mode: session.mode, workspaceRoot: session.header.cwd }) } : get(name);
  const rows = new Map();
  rows.put = async (key, row) => rows.set(key, positionGrantDomain.tables.grants.valueSchema.parse(row));
  runtime.positionPermissions = new PositionPermissions(ctx, rows);
  const refreshed = [];
  runtime.adapter.refreshPosition = key => refreshed.push(key);
  const spec = createSupervisedModuleSpec({ id: 'simulation-team', tools: { allow: ['bash', 'edit'], deny: ['edit'] } });
  spec.positions.worker.permissions = { preset: full };
  spec.positions.peer = { role: 'Agent', tools: { allow: ['read'] } };
  const ref = exact(await library.put('modules', spec));
  const request = async (operation, args, peer = owner) => {
    const post = operation !== 'permissions';
    const body = { rootId: agent.id, ...args };
    const req = Readable.from(post ? [JSON.stringify(body)] : []);
    req.method = post ? 'POST' : 'GET';
    req.url = `/plugins/slot-agents/position-${operation}?${new URLSearchParams(body)}`;
    req.headers = { 'content-type': 'application/json' };
    const res = { writeHead(status) { this.status = status; }, end(json) { this.body = JSON.parse(json); } };
    await moduleDashboardHandler(ctx, runtime, `position-${operation}`)(req, res, peer);
    return res;
  };
  return { ...c, workspace, ctx, rows, ref, spec, request, refreshed };
}

test('owner grants one published position; subsequent instances reuse it and revocation blocks new calls', async t => {
  const { runtime, root, agent, rows, spec, ref, request, invoke, refreshed, ctx } = await setup(t);
  const instantiate = (module, alias = 'case1') => invoke('Coordinator', 'instantiate_module', { module, alias });
  await assert.rejects(invoke('Coordinator', 'check_module', { module: ref }), /岗位权限批准/);
  await assert.rejects(instantiate(ref), /岗位权限批准/);
  await assert.rejects(instantiate(spec), /临时模块不能提权/);
  assert.equal(root.record.moduleInstances.length, 0);
  const preview = await request('permissions', ref);
  assert.equal(preview.status, 200);
  const [{ key, tools, needsGrant, granted }] = preview.body.positions;
  assert.deepEqual([tools, needsGrant, granted], [['bash'], true, false]);
  const body = { ...ref, confirm: 'grant', key };
  assert.equal((await request('grant', body)).status, 200);
  assert.equal((await invoke('Coordinator', 'check_module', { module: ref })).ok, true);
  assert.equal((await request('permissions', ref)).body.positions[0].granted, true);
  assert.deepEqual(refreshed, [key]);
  for (const alias of ['first', 'second']) {
    const { instanceId } = await instantiate(ref, alias);
    await invoke('Provisioner', 'fulfill_provision');
    const seats = runtime.instanceSessions(root, instanceId);
    const worker = seats.find(m => m.position === 'worker');
    assert.equal(worker.row.options.positionPermission.key, key);
    assert.equal(seats.find(m => m.position === 'peer').row.options.positionPermission, undefined);
    assert.equal(agent.session.mode, 'workspace-write');
    worker.row.options.positionPermission.require();
  }
  const instance = root.record.moduleInstances[0];
  const restarted = new PositionPermissions(ctx, rows);
  const nextRoot = { ...root, id: 'another-root', agent: { session: structuredClone(root.agent.session) } };
  const permission = restarted.bind(nextRoot, instance, 'worker');
  permission.require();
  assert.throws(() => restarted.bind(nextRoot, instance, 'peer'), /岗位不属于/);
  const modified = structuredClone(instance.module);
  modified.positions.worker.context = 'new behavior';
  assert.throws(() => restarted.preflight(root, modified, ref), /岗位权限批准/);
  assert.throws(() => restarted.preflight(root, instance.module, { ...ref, revision: 2 }), /岗位权限批准/);
  assert.throws(() => restarted.preflight(root, instance.module, { ...ref, hash: 'a'.repeat(64) }), /岗位权限批准/);
  assert.throws(() => restarted.preflight(root, instance.module, null), /临时模块/);
  nextRoot.agent.session.header.cwd = process.cwd();
  assert.throws(() => permission.require(), /工作区已变化/);
  nextRoot.store = { workspace: process.cwd() };
  assert.deepEqual((await restarted.inspect(nextRoot)).grants, []);
  await assert.rejects(restarted.revoke(nextRoot, key), /当前工作区/);
  assert.throws(() => restarted.preflight(nextRoot, instance.module, ref), /岗位权限批准/);
  assert.equal((await request('revoke', { confirm: 'revoke', key })).status, 200);
  assert.deepEqual(refreshed, [key, key]);
  assert.equal(rows.size, 0);
  await assert.rejects(invoke('Coordinator', 'call_module', { instanceId: instance.id, objective: 'test' }), /岗位权限批准/);
  assert.equal(root.record.moduleCalls.length, 0);
});

test('only the interactive owner may confirm the exact compiled request; no grant via role tool or action', async t => {
  const { request, rows, ref, ctx, agent, root } = await setup(t);
  const { key } = (await request('permissions', ref)).body.positions[0];
  const body = { ...ref, key, confirm: 'grant' };
  for (const peer of [{ principal: { kind: 'other' } }, { ...owner, interactions: 'none' }])
    assert.equal((await request('grant', body, peer)).status, 403);
  for (const changed of [{ key: 'f'.repeat(64) }, { confirm: false }, { revision: 9 }, { preset: full }, { workspace: '/' }])
    assert.notEqual((await request('grant', { ...body, ...changed })).status, 200);
  assert.ok(!Object.keys(MODULE_TOOL_CONTRACTS).some(name => name.includes('position_grant')));
  ctx.permissionPresets.resolve = () => ({ sandbox: 'workspace-write' });
  assert.match((await request('permissions', ref)).body.positions[0].error, /宿主未提供/);
  assert.equal((await request('grant', body)).status, 403);
  ctx.permissionPresets.resolve = sandbox => { if (sandbox === full) throw new Error('unknown preset'); return { sandbox }; };
  assert.equal((await request('grant', body)).status, 403);
  ctx.permissionPresets.resolve = sandbox => ({ sandbox });
  for (const mode of ['custom', 'auto']) {
    agent.session.mode = mode;
    assert.equal((await request('grant', body)).status, 403);
  }
  agent.session.mode = full;
  assert.equal((await request('permissions', ref)).body.positions[0].needsGrant, false);
  assert.equal((await request('grant', body)).status, 409);
  agent.session.mode = 'workspace-write';
  const compile = root.library.compile.bind(root.library);
  root.library.compile = async ref => { const entry = await compile(ref); ctx.agents.get = () => undefined; return entry; };
  assert.notEqual((await request('grant', body)).status, 200);
  assert.equal(rows.size, 0);
});

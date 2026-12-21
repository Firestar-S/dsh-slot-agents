import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { apply, currentRuntime, defaultRootModule, inject } from '../../src/plugin.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { createExecutionPlan } from '../../src/module/execution-plan.js';

async function fixture(t, { preset = 'other', existing = false } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'module-plugin-test-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'module-plugin-test-')), true);
  const listeners = new Map(), effects = [], commands = new Map(), agents = new Map(), requests = new Map();
  const domain = { table() { const values = new Map(); return { get: key => values.get(key), put: async (key, value) => values.set(key, value) }; }, async close() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace, agentPreset: preset }, snapshotEvents: () => [] }, ctx: { tools: { getAll: () => [] }, on(name, fn) { requests.set(name, fn); } } };
  if (existing) agents.set(agent.id, agent);
  const ctx = {
    storageDomain: { async open() { return domain; } },
    on(name, fn) { if (!listeners.has(name)) listeners.set(name, []); listeners.get(name).push(fn); return () => {}; },
    effect(fn) { const dispose = fn(); effects.push(dispose); return dispose; },
    inject() {}, get() { return undefined; },
    commands: { register(command) { commands.set(command.name, command); } },
    agents: { get: id => agents.get(id), list: () => [...agents.values()] },
    agentPresets: { async resolve() { return {}; }, async select(value, name) { value.session.header.agentPreset = name; } },
  };
  t.after(async () => { for (const dispose of effects.reverse()) await dispose?.(); await rm(workspace, { recursive: true, force: true }); });
  return { workspace, agent, agents, ctx, commands, requests, async emit(name, ...args) { for (const fn of listeners.get(name) ?? []) await fn(...args); } };
}

test('native default root has structural roles, execution policy and no package dependency', () => {
  const module = defaultRootModule(), plan = createExecutionPlan(module);
  assert.equal(module.format, 'slot-agents/module');
  assert.equal(module.entry, 'coordinator');
  assert.equal(module.positions.clerk.role, 'Clerk');
  assert.equal(plan.roles.Coordinator, 'coordinator');
  assert.deepEqual(module.positions.worker.tools.allow, ['read', 'glob', 'grep', 'write', 'edit', 'bash']);
  assert.deepEqual(module.uses, {});
  assert.equal(inject.includes('storageDomain'), true);
});

test('plugin registers only minimal native commands and closes real lifecycle', async (t) => {
  const h = await fixture(t);
  await apply(h.ctx);
  assert.ok(currentRuntime() instanceof ModuleRuntime);
  assert.deepEqual([...h.commands.keys()].sort(), ['module-load', 'module-off', 'module-status']);
  const wrong = await h.commands.get('module-status').handler({ agent: h.agent, signal: new AbortController().signal });
  assert.equal(wrong.kind, 'error');
  assert.match(wrong.text, /Exact live/);
});

test('plugin exposes the narrow capability-policy registration seam to private extensions', async (t) => {
  const h = await fixture(t);
  let offered;
  h.ctx.provide = (name, value) => { assert.equal(name, 'slotAgents'); offered = value; return () => {}; };
  await apply(h.ctx);
  assert.equal(offered.apiVersion, 1);
  assert.equal(offered.capabilities, currentRuntime().capabilityPolicies);
  let dispose;
  h.ctx.effect(() => (dispose = offered.capabilities.register({
    id: 'private.fixture', version: '1.0.0', tools: ['read'],
    compile: request => ({ allow: request?.read === true ? ['read'] : [] }),
  })));
  assert.equal(offered.capabilities.owner('read').id, 'private.fixture');
  dispose();
  assert.equal(offered.capabilities.owner('read'), undefined);
});

test('new-session command compiles a native default and first-request gate waits initialization', async (t) => {
  const h = await fixture(t);
  await apply(h.ctx);
  const runtime = currentRuntime();
  const seen = [];
  runtime.initialize = async (agent, module, options) => { seen.push({ agent, module, options }); runtime.roots.set(agent.id, { id: agent.id }); return { rootId: agent.id }; };
  h.agents.set(h.agent.id, h.agent);
  await h.emit('agent/created', { agent: h.agent });
  const command = await h.commands.get('module-load').handler({ agent: h.agent, rawInput: '', signal: new AbortController().signal });
  assert.equal(command.kind, 'success');
  assert.equal(seen[0].module.entry, 'coordinator');
  assert.equal(h.agent.session.header.agentPreset, 'slot-agents-worker');
  let next = false;
  await h.requests.get('agent/request')({}, () => { next = true; });
  assert.equal(next, true);
  runtime.roots.clear(); // mock roots do not own real stores
});

test('legacy root first request fails explicitly and never silently rewrites records', async (t) => {
  const h = await fixture(t, { preset: 'slot-agents-worker' });
  const rootDir = join(h.workspace, 'library/task-record/root');
  await mkdir(rootDir, { recursive: true });
  await writeFile(join(rootDir, 'root.json'), '{}');
  await apply(h.ctx);
  h.agents.set(h.agent.id, h.agent);
  const runtime = currentRuntime();
  runtime.initialize = async (_agent, module, options) => {
    assert.equal(module, null); assert.equal(options.restore, true);
    throw new Error('Legacy workflow roots require explicit migration or a new session');
  };
  t.mock.method(ModuleStore, 'needsRecovery', async () => false);
  await h.emit('agent/created', { agent: h.agent });
  let next = false;
  await assert.rejects(h.requests.get('agent/request')({}, () => { next = true; }), /Legacy.*new session/);
  assert.equal(next, false);
});

for (const active of [false, true]) test(`startup discovery is nonblocking; background work=${active}`, { timeout: 5000 }, async t => {
  const h = await fixture(t, { existing: true });
  const routes = new Map();
  h.ctx.inject = (_, install) => install({ ...h.ctx, get: () => ({ requestRejection() {} }), webServer: {
    register(route) { routes.set(route.path, route.handler); },
  } });
  async function get(operation) {
    let body;
    await routes.get(`/plugins/slot-agents/${operation}`)({ method: 'GET', url: '/?rootId=root' }, {
      writeHead(status) { assert.equal(status, 200); }, end(text) { body = JSON.parse(text); },
    }, { principal: { kind: 'owner' } });
    return body;
  }
  const check = Promise.withResolvers(), started = Promise.withResolvers(), ready = Promise.withResolvers();
  t.mock.method(ModuleStore, 'exists', async () => true);
  t.mock.method(ModuleStore, 'needsRecovery', async () => { started.resolve(); return check.promise; });
  await apply(h.ctx);
  const runtime = currentRuntime();
  let count = 0;
  runtime.initialize = async (agent, module, options) => {
    assert.equal(options.restore, true);
    count++;
    runtime.roots.set(agent.id, { id: agent.id, agent });
    ready.resolve();
  };
  await started.promise;
  check.resolve(active);
  if (active) await ready.promise;
  else {
    assert.deepEqual((await get('roots')).roots, [{ rootId: 'root', title: 'root' }]);
    assert.equal(count, 0);
    const [setup, next] = await Promise.all([get('setup'), h.requests.get('agent/request')({}, () => 'ready')]);
    assert.equal(setup.loaded, true);
    assert.equal(next, 'ready');
  }
  assert.equal(count, 1);
  runtime.roots.clear();
});

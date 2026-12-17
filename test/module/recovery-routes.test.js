import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { tempWorkspace } from '../support/temp.js';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

async function drain(runtime) {
  for (let i = 0; i < 100; i++) {
    const jobs = [...runtime.operations, ...runtime.queues.values()];
    if (!jobs.length) return;
    await Promise.all(jobs);
  }
  throw new Error('Runtime did not drain');
}
async function fixture(t) {
  const workspace = await tempWorkspace('recovery-routes-');
  const values = new Map(), key = 'a'.repeat(64);
  const anchor = { async read(id) { return structuredClone(values.get(id) ?? null); }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const library = new AssetLibrary({ workspace });
  const module = createSupervisedModuleSpec({ id: 'route-root' });
  module.positions.coordinator = { role: 'Coordinator' }; module.entry = 'coordinator';
  const definition = createSupervisedModuleSpec({ id: 'route-team' });
  // Historical fixture: report settlement is not the subject of this route test.
  definition.limits = { ...(definition.limits ?? {}), reviewMode: 'off' };
  const entry = await library.put('modules', definition);
  const delivered = [];
  const make = async (options, existing) => ({ agent: existing ?? { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (agent, options) => make(options, agent), createRole: make, resumeRole: make,
    followup(row, value) { delivered.push({ id: row.agent.id, message: JSON.parse(value) }); }, async dispose() {} };
  const roots = { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key, anchor, module }) };
  const runtime = new ModuleRuntime({ on() { return () => {}; } }, { adapter, roots, library: () => library });
  await runtime.initialize({ id: 'root' }, module); await drain(runtime);
  const root = runtime.root('root');
  t.after(async () => { await drain(runtime); await runtime.dispose(); });
  const invokeTool = async (member, name, args = {}) => {
    const result = await member.row.options.tools.find(tool => tool.name === name).execute(args, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() {} });
    if (member !== root.coordinator) await runtime.afterTurn(member, { data: { reason: { kind: 'completed' } } });
    await drain(runtime); return result;
  };
  const { instanceId } = await invokeTool(root.coordinator, 'instantiate_module', { module: { id: entry.id, revision: entry.revision, hash: entry.hash }, alias: 'team' });
  await invokeTool(runtime.members.get(root.record.rootProvisionerId), 'fulfill_provision');
  const { callId } = await invokeTool(root.coordinator, 'call_module', { instanceId, objective: 'Original route objective' });
  await invokeTool(runtime.roleMember(root, instanceId, 'Supervisor'), 'submit_report', { outputs: {}, summary: 'Historical result' });
  let rejection, unavailable = false;
  const agents = new Map([['root', root.agent]]);
  const ctx = { agents, get() { if (unavailable) throw new Error('No connection'); return { requestRejection: () => rejection }; } };
  const body = { rootId: root.id, sourceCallId: callId, targetInstanceId: instanceId };
  const request = async (overrides = {}, { method = 'POST', contentType = 'application/json', raw } = {}) => {
    const req = Readable.from([raw ?? JSON.stringify({ ...body, ...overrides })]);
    Object.assign(req, { method, url: '/plugins/slot-agents/recovery-call', headers: { 'content-type': contentType } });
    const res = { headers: {}, setHeader(name, value) { this.headers[name] = value; }, writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(value); } };
    await moduleDashboardHandler(ctx, runtime, 'recovery-call')(req, res); return res;
  };
  return { runtime, root, agents, request, callId, instanceId, delivered, reject(value) { rejection = value; }, unavailable(value) { unavailable = value; } };
}

function instrument(h) {
  const events = [];
  let inside = false;
  const serial = h.runtime.serial.bind(h.runtime), save = h.runtime.save.bind(h.runtime), kick = h.runtime.kick.bind(h.runtime), execute = h.runtime.executeTool.bind(h.runtime);
  h.runtime.serial = (id, fn) => serial(id, async () => { events.push('serial-enter'); inside = true; try { return await fn(); } finally { inside = false; events.push('serial-exit'); } });
  h.runtime.save = async root => { events.push('save'); return save(root); };
  h.runtime.kick = async root => { assert.equal(inside, false, 'kick must occur after parent serial completes'); events.push('kick'); return kick(root); };
  h.runtime.executeTool = async (...args) => { assert.equal(inside, true, 'native call must execute inside root serial'); events.push('execute'); return execute(...args); };
  return { events, serial, execute };
}

test('recovery route human authentication, POST JSON and strict field whitelist fail before dispatch', async t => {
  const h = await fixture(t), { events } = instrument(h);
  for (const status of [401, 403]) { h.reject(status); assert.equal((await h.request()).status, status); }
  h.reject(undefined); h.unavailable(true); assert.equal((await h.request()).status, 503); h.unavailable(false);
  const method = await h.request({}, { method: 'GET' }); assert.equal(method.status, 405); assert.equal(method.headers.allow, 'POST');
  assert.equal((await h.request({}, { contentType: 'text/plain' })).status, 415);
  assert.equal((await h.request({ replayDelivery: true })).status, 400);
  assert.equal((await h.request({}, { raw: '[]' })).status, 400);
  assert.equal((await h.request({ rootId: 'missing' })).status, 404);
  h.agents.set('root', { id: 'root' });
  const stale = await h.request(); assert.equal(stale.status, 400); assert.match(stale.body.error, /not live/);
  assert.deepEqual(events, []);
  assert.equal(h.root.record.recoveryAttempts, undefined);
});

test('recovery route creates under serial, saves association before kick and never replays old deliveries', async t => {
  const h = await fixture(t), old = structuredClone(h.root.record.deliveries), count = h.delivered.length;
  const { events } = instrument(h);
  const response = await h.request({ objective: 'Inspect actual environment and continue only missing work' });
  assert.equal(response.status, 200); assert.equal(response.body.ok, true);
  const { newCallId, recoveryAttemptId } = response.body.result;
  assert.notEqual(newCallId, h.callId);
  const firstKick = events.indexOf('kick');
  assert.deepEqual(events.slice(0, firstKick + 1), ['serial-enter', 'execute', 'save', 'serial-exit', 'kick']);
  assert.deepEqual(h.root.record.deliveries.slice(0, old.length), old);
  assert.equal(h.delivered.length, count + 1);
  assert.equal(h.delivered.at(-1).message.assignment.callId, newCallId);
  assert.equal(h.root.store.record.recoveryAttempts.find(attempt => attempt.id === recoveryAttemptId).newCallId, newCallId, 'signed saved record contains association');
});

test('liveRoot is rechecked after waiting for root serial, not just before enqueue', async t => {
  const h = await fixture(t), { events, serial } = instrument(h);
  let release, queued;
  const enqueued = new Promise(resolve => { queued = resolve; });
  const blocked = serial(h.root.id, () => new Promise(resolve => { release = resolve; }));
  const instrumentedSerial = h.runtime.serial;
  h.runtime.serial = (...args) => { const result = instrumentedSerial(...args); queued(); return result; };
  const pending = h.request();
  await enqueued;
  h.agents.set('root', { id: 'root' }); release(); await blocked;
  const response = await pending;
  assert.equal(response.status, 400); assert.match(response.body.error, /not live/);
  assert.ok(!events.includes('execute')); assert.ok(!events.includes('kick'));
});

test('invalid inputs and foreign source or target ownership save rejection state without kicking', async t => {
  const h = await fixture(t);
  const foreign = h.root.registry.instantiate({ ownerId: 'foreign-owner', alias: 'foreign', module: h.root.registry.instance(h.instanceId).module });
  const foreignCall = h.root.registry.beginCall(foreign.id, 'foreign-owner', { objective: 'Foreign objective' });
  h.root.registry.transition(foreignCall.id, 'foreign-owner', 'failed');
  const { events } = instrument(h);
  for (const args of [{ sourceCallId: foreignCall.id }, { targetInstanceId: foreign.id }, { inputs: { undeclaredRecovery: true } }]) {
    events.length = 0;
    const response = await h.request(args);
    assert.equal(response.status, 400);
    assert.match(response.body.error, /ownership|unknown|undeclared/i);
    assert.ok(events.includes('save')); assert.ok(!events.includes('kick'));
  }
  assert.equal(h.root.record.moduleCalls.length, 2);
  assert.equal(h.root.store.record.recoveryAttempts.at(-1).status, 'failed');
});

test('native error after call creation persists failed attempt and new identity without kick or rollback claims', async t => {
  const h = await fixture(t), count = h.delivered.length;
  const { events, execute } = instrument(h);
  h.runtime.executeTool = async (...args) => { events.push('execute'); await execute(...args); throw new Error('Host failed after creating call'); };
  const response = await h.request();
  assert.equal(response.status, 400); assert.match(response.body.error, /Host failed/);
  assert.deepEqual(events, ['serial-enter', 'execute', 'save', 'serial-exit']);
  assert.equal(h.delivered.length, count, 'failed route never kicks queued work');
  const attempt = h.root.store.record.recoveryAttempts.at(-1);
  assert.equal(attempt.status, 'failed'); assert.ok(attempt.newCallId);
  assert.equal(attempt.externalEffectsRolledBack, false);
  assert.equal(h.root.registry.callRecord(attempt.newCallId).status, 'running');
  assert.equal(h.root.registry.callRecord(h.callId).status, 'succeeded');
});

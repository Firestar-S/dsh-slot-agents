import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CapabilityPolicies, CapabilityPolicyError, createToolRegistry, createSupervisedModuleSpec,
} from '../../src/index.js';
import { Config } from '../../src/plugin.js';
import { conversation } from '../support/conversation.js';

const hostTools = [
  { name: 'vault_read', effects: ['read'] },
  { name: 'vault_search', effects: ['read'] },
  { name: 'vault_fetch', effects: ['network', 'read'] },
  { name: 'vault_export', effects: ['external-write'] },
  { name: 'vault_write', effects: ['write'] },
];
const registry = createToolRegistry(Config({ hostTools }).hostTools);
const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const abort = new AbortController().signal;

function archivePolicy() {
  return {
    id: 'acme.archive', version: '1.2.0', tools: ['vault_read', 'vault_search', 'vault_fetch', 'vault_export'],
    compile(request, context) {
      if (context.rootId !== undefined) assert.equal(typeof context.rootId, 'string');
      if (!request || !['inspect', 'export'].includes(request.mode) || typeof request.room !== 'string') {
        throw new CapabilityPolicyError('ARCHIVE_REQUEST_INVALID', 'mode must be inspect/export and room must be a string');
      }
      return { allow: request.mode === 'inspect' ? ['vault_read', 'vault_search', 'vault_fetch'] : ['vault_read', 'vault_search', 'vault_fetch', 'vault_export'],
        grant: { room: request.room }, summary: `${request.mode} in ${request.room}` };
    },
    check({ tool, args, grant }) {
      if (tool === 'vault_search' && args.room && args.room !== grant.data.room) {
        return { allow: false, code: 'ROOM_OUT_OF_SCOPE', reason: `Search room ${args.room} is outside ${grant.data.room}.`, remedy: 'Use a separately authorized call.' };
      }
      if (args.force === true) throw new Error('archive index unavailable');
      return { allow: true };
    },
  };
}

function quotaPolicy() {
  return {
    id: 'meter.quota', version: '0.4.0', tools: ['vault_write'],
    compile(request) {
      if (!Number.isSafeInteger(request.units) || request.units < 1 || request.units > 2) throw new Error('units must be 1 or 2');
      return { allow: ['vault_write'], grant: { units: request.units }, summary: `${request.units} write unit(s)` };
    },
    check({ args, grant }) { return { allow: (args.units ?? 1) <= grant.data.units }; },
  };
}

test('registry namespaces are opaque, exclusive and disposal-safe', () => {
  const registry = new CapabilityPolicies();
  const archive = registry.register(archivePolicy());
  assert.equal(registry.owner('vault_read').id, 'acme.archive');
  assert.equal(registry.owner('read'), undefined, 'built-in unrelated tools are not claimed');
  assert.equal(registry.revision, 1);
  assert.throws(() => registry.register(archivePolicy()), /namespace already registered/);
  assert.throws(() => registry.register({ id: 'other.vendor', version: '1', tools: ['vault_read'], compile: () => ({ allow: [] }) }), /already governed/);
  assert.throws(() => registry.register({ id: 'Bad Space', version: '1', tools: ['x'], compile: () => ({ allow: [] }) }), /namespace/);
  const quota = registry.register(quotaPolicy());
  assert.equal(registry.list().length, 2);
  archive();
  archive();
  assert.equal(registry.owner('vault_read'), undefined);
  assert.equal(registry.owner('vault_write').id, 'meter.quota');
  quota();
  assert.equal(registry.list().length, 0);
});

test('compile and evaluate fail closed for unknown, malformed and throwing policies', () => {
  const registry = new CapabilityPolicies();
  const dispose = registry.register(archivePolicy());
  assert.throws(() => registry.compile({ 'missing.vendor': {} }), error => error.code === 'CAPABILITY_POLICY_UNAVAILABLE');
  assert.throws(() => registry.compile({ 'acme.archive': { mode: 'inspect', room: 7 } }), error => error.code === 'ARCHIVE_REQUEST_INVALID');
  const missing = registry.compile({});
  assert.equal(registry.allows(missing, 'vault_read').code, 'CAPABILITY_GRANT_MISSING');
  const inspect = registry.compile({ 'acme.archive': { mode: 'inspect', room: 'reading' } });
  assert.equal(registry.allows(inspect, 'vault_export').code, 'CAPABILITY_NOT_IN_GRANT');
  const args = { room: 'reading' };
  assert.equal(registry.evaluate(inspect, 'vault_search', { args }).allowed, true);
  const outside = registry.evaluate(inspect, 'vault_search', { args: { room: 'storage' } });
  assert.equal(outside.allowed, false);
  assert.equal(outside.code, 'ROOM_OUT_OF_SCOPE');
  assert.match(outside.remedy, /separately authorized/);
  assert.equal(registry.evaluate(inspect, 'vault_search', { args: { force: true } }).code, 'CAPABILITY_POLICY_ERROR');
  const invalid = registry.register({ id: 'invalid.grants', version: '1', tools: ['x'], compile: () => ({ allow: ['unclaimed'] }) });
  assert.throws(() => registry.compile({ 'invalid.grants': {} }), error => error.code === 'CAPABILITY_POLICY_INVALID');
  invalid();
  dispose();
});

test('two unrelated private namespaces compose through core intersection and Host enforcement', { timeout: 30000 }, async t => {
  const c = await conversation(t, { seed: false, toolRegistry: registry });
  const disposeArchive = c.runtime.capabilityPolicies.register(archivePolicy());
  const disposeQuota = c.runtime.capabilityPolicies.register(quotaPolicy());
  t.after(() => { disposeArchive(); disposeQuota(); });
  const module = createSupervisedModuleSpec({ id: 'capability-lab',
    tools: { allow: ['read', 'vault_read', 'vault_search', 'vault_fetch', 'vault_export', 'vault_write'], deny: [] } });
  const created = await c.invoke('Coordinator', 'instantiate_module', { module, alias: 'policy-lab' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const instanceId = created.instanceId;

  const inspectOnly = { 'acme.archive': { mode: 'inspect', room: 'reading' } };
  const preview = await c.invoke('Coordinator', 'preview_capabilities', { instanceId, authorization: inspectOnly });
  assert.equal(preview.ok, true);
  assert.deepEqual(preview.authorization.supplied, ['acme.archive']);
  const seat = preview.seats.find(item => item.position === 'worker');
  assert.deepEqual(seat.eligible, ['read', 'vault_read', 'vault_search', 'vault_fetch']);
  assert.ok(seat.hidden.some(item => item.tool === 'vault_export' && item.code === 'CAPABILITY_NOT_IN_GRANT'));
  assert.ok(seat.hidden.some(item => item.tool === 'vault_write' && item.code === 'CAPABILITY_GRANT_MISSING'));
  assert.equal(preview.authorization.policies.find(p => p.id === 'meter.quota').status, 'missing');
  const both = { ...inspectOnly, 'meter.quota': { units: 1 } };
  const bothPreview = await c.invoke('Coordinator', 'preview_capabilities', { instanceId, authorization: both });
  const bothSeat = bothPreview.seats.find(item => item.position === 'worker');
  assert.deepEqual(bothSeat.eligible, ['read', 'vault_read', 'vault_search', 'vault_fetch', 'vault_write']);
  assert.ok(bothSeat.hidden.some(item => item.tool === 'vault_export' && item.code === 'CAPABILITY_NOT_IN_GRANT'));
  assert.ok(bothPreview.authorization.policies.every(item => item.status === 'ready'));

  const offline = await c.invoke('Coordinator', 'preview_capabilities', { instanceId, readOnly: true, authorization: inspectOnly });
  const offlineSeat = offline.seats.find(item => item.position === 'worker');
  assert.deepEqual(offlineSeat.eligible, ['read', 'vault_read', 'vault_search']);
  assert.ok(offlineSeat.hidden.some(item => item.tool === 'vault_fetch' && item.code === 'LEGACY_READ_ONLY_FILTERED'));
  assert.ok(offlineSeat.hidden.some(item => item.tool === 'vault_export' && item.code === 'LEGACY_READ_ONLY_FILTERED'));
  assert.ok(offlineSeat.hidden.every(item => item.code === 'LEGACY_READ_ONLY_FILTERED' || item.code === 'CAPABILITY_GRANT_MISSING'));

  const unknown = await c.invoke('Coordinator', 'preview_capabilities', { instanceId, authorization: { 'not.installed': {} } });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'CAPABILITY_POLICY_UNAVAILABLE');
  await c.reject('Coordinator', 'call_module', { instanceId, objective: 'Unknown authority', authorization: { 'not.installed': {} } }, /CAPABILITY_POLICY_UNAVAILABLE/);

  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Inspect the reading room', authorization: inspectOnly });
  assert.equal(call.status, 'running');
  const callRecord = c.root.registry.callRecord(call.callId);
  assert.deepEqual(callRecord.authorization, inspectOnly, 'the exact namespaced request is persisted for restore and audit');
  assert.equal((await c.invoke('Coordinator', 'inspect_call', { callId: call.callId })).authorization['acme.archive'].room, 'reading');
  const worker = c.member('Agent', instanceId);
  assert.deepEqual(c.runtime.nativeToolScope(c.root, worker, callRecord), ['read', 'vault_read', 'vault_search', 'vault_fetch']);
  assert.equal(c.runtime.nativeToolScope(c.root, worker, callRecord).includes('vault_write'), false);

  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['Inspect the reading room'] } }, { instanceId });
  const review = c.member('Reviewer', instanceId).row.messages.at(-1);
  assert.deepEqual(review.inputs.definition.context.executionTools, ['read', 'vault_read', 'vault_search', 'vault_fetch']);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve', feedback: 'The work stays within the reviewed capability ceiling' }, { instanceId });
  assert.equal(worker.busy, true);

  const exec = args => ({ agent: worker.row.agent, signal: abort, arguments: args });
  assert.equal(worker.row.options.canExecute('vault_read', exec({})), true);
  assert.equal(worker.row.options.canExecute('vault_search', exec({ room: 'reading' })), true);
  const outside = worker.row.options.canExecute('vault_search', exec({ room: 'storage' }));
  assert.match(outside, /ROOM_OUT_OF_SCOPE/);
  assert.match(outside, /separately authorized/);
  assert.match(worker.row.options.canExecute('vault_export', exec({})), /CAPABILITY_NOT_IN_GRANT/);
  assert.match(worker.row.options.canExecute('vault_write', exec({})), /CAPABILITY_GRANT_MISSING/);
  assert.match(worker.row.options.canExecute('vault_search', exec({ force: true })), /CAPABILITY_POLICY_ERROR/);
});

test('root user pause is visible in the same routing snapshot that rejects dispatch', async t => {
  const c = await conversation(t, { seed: false });
  c.root.record.userPaused = true;
  const listed = await c.invoke('Coordinator', 'list_active_tasks');
  assert.equal(listed.root.userPaused, true);
  assert.equal(listed.root.dispatchAllowed, false);
  assert.ok(listed.tasks.every(task => task.dispatchAllowed === false));
  await c.reject('Coordinator', 'ask_secretary', { objective: 'Can this run?' }, /paused by the user/);
  c.root.record.userPaused = false;
  const resumed = await c.invoke('Coordinator', 'list_active_tasks');
  assert.equal(resumed.root.dispatchAllowed, true);
});

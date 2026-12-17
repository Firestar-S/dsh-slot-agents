import test from 'node:test';
import assert from 'node:assert/strict';
import { tempWorkspace } from '../support/temp.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { requestRecoveryCall } from '../../src/dashboard/recovery-service.js';

class Anchor {
  values = new Map();
  async read(id) { return structuredClone(this.values.get(id) ?? null); }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
  async key() { return 'f'.repeat(64); }
}
function adapter() {
  const delivered = [];
  const make = async (options, existing) => ({ agent: existing ?? { id: options.id }, options, async dispose() {} });
  return { delivered, setupExisting: (agent, options) => make(options, agent), createRole: make, resumeRole: make,
    followup(row, value) { delivered.push({ id: row.agent.id, message: JSON.parse(value) }); }, async dispose() {} };
}
async function drain(runtime) {
  for (let pass = 0; pass < 100; pass++) {
    const jobs = [...runtime.operations, ...runtime.queues.values()];
    if (!jobs.length) return;
    await Promise.all(jobs);
  }
  throw new Error('Runtime did not drain');
}
const end = { data: { reason: { kind: 'completed' } } };
async function fixture(t, { requiredInput = false } = {}) {
  const workspace = await tempWorkspace('recovery-service-');
  const anchor = new Anchor(), key = 'f'.repeat(64), library = new AssetLibrary({ workspace });
  const module = createSupervisedModuleSpec({ id: 'service-root' });
  module.positions.coordinator = { role: 'Coordinator' }; module.entry = 'coordinator';
  const child = createSupervisedModuleSpec({ id: 'service-team', tools: { allow: ['read'], deny: [] } });
  if (requiredInput) child.interface.inputs = { topic: { type: 'string', required: true } };
  const entry = await library.put('modules', child);
  const host = adapter();
  const roots = {
    initialize: (rootId, _agent, definition) => ModuleStore.initialize({ workspace, rootId, key, anchor, module: definition }),
    open: rootId => ModuleStore.open({ workspace, rootId, key, anchor }),
  };
  const runtime = new ModuleRuntime({ on() { return () => {}; } }, { adapter: host, roots, library: () => library });
  await runtime.initialize({ id: 'root' }, module); await drain(runtime);
  const root = runtime.root('root');
  t.after(async () => { await drain(runtime); await runtime.dispose(); });
  const exec = () => ({ agent: root.coordinator.row.agent, signal: new AbortController().signal });
  const invoke = async (member, name, args = {}) => {
    const tool = member.row.options.tools.find(value => value.name === name); assert.ok(tool);
    const result = await tool.execute(args, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() {} });
    if (member.role !== 'Coordinator') await runtime.afterTurn(member, end);
    await drain(runtime);
    if (name === 'submit_report' && result?.status === 'verifying') {
      const instanceId = root.registry.callRecord(result.callId).instanceId;
      const reviewer = runtime.roleMember(root, instanceId, 'Reviewer');
      const reviewTool = reviewer.row.options.tools.find(item => item.name === 'submit_review');
      await reviewTool.execute({ verdict: 'approve', feedback: 'Post-stage verification approved' },
        { agent: reviewer.row.agent, signal: new AbortController().signal, concludeTurn() {} });
      await runtime.afterTurn(reviewer, end); await drain(runtime);
    }
    return result;
  };
  const create = async (alias = 'team') => {
    const { instanceId } = await invoke(root.coordinator, 'instantiate_module', { module: { id: entry.id, revision: entry.revision, hash: entry.hash }, alias });
    await invoke(runtime.members.get(root.record.rootProvisionerId), 'fulfill_provision');
    return instanceId;
  };
  const instanceId = await create();
  const { callId } = await invoke(root.coordinator, 'call_module', { instanceId, objective: 'Original objective', ...(requiredInput ? { inputs: { topic: 'original explicit input' } } : {}) });
  const supervisor = runtime.roleMember(root, instanceId, 'Supervisor');
  await invoke(supervisor, 'submit_report', { outputs: {}, summary: 'Previously reported success', evidence: [{ path: '/old/result', claim: 'unverified historical fact' }] });
  assert.equal(root.registry.callRecord(callId).status, 'succeeded');
  // Emulates parent route contract: authenticated serial, native exec, save on
  // success/error, then kick. The service must never start a nested serial.
  const recover = (args = {}, execution = exec()) => runtime.serial(root.id, async () => {
    try { const result = await requestRecoveryCall(runtime, root, { sourceCallId: callId, targetInstanceId: instanceId, ...args }, execution); await runtime.save(root); return result; }
    catch (error) { await runtime.save(root); throw error; }
  });
  return { runtime, root, host, roots, callId, instanceId, supervisor, recover, invoke, create, exec };
}

test('new native call carries selected facts, never replays history, and persists its association', async t => {
  const f = await fixture(t);
  const source = structuredClone(f.root.registry.callRecord(f.callId));
  const oldDeliveries = structuredClone(f.root.record.deliveries);
  const oldMessages = f.host.delivered.length;
  const result = await f.recover({ objective: 'Check the actual files; finish only missing work' });
  assert.notEqual(result.newCallId, f.callId);
  assert.equal(result.externalEffectsRolledBack, false);
  assert.deepEqual(f.root.registry.callRecord(f.callId), source);
  assert.deepEqual(f.root.record.deliveries.slice(0, oldDeliveries.length), oldDeliveries);
  assert.equal(f.host.delivered.length, oldMessages, 'parent saves before kicking new work');
  const call = f.root.registry.callRecord(result.newCallId);
  assert.deepEqual(call.inputs, {}, 'module has no recovery input port; facts must not become undeclared inputs');
  assert.equal(call.parentCallId, null, 'recovery is not falsely modeled as a live child of historical call');
  assert.match(call.objective, /Original objective/);
  assert.match(call.objective, /Previously reported success/);
  assert.match(call.objective, /\/old\/result/);
  assert.match(call.objective, /实际环境/);
  assert.match(call.objective, /Supervisor/);
  assert.match(call.objective, /Reviewer/);
  const attempt = f.root.record.recoveryAttempts[0];
  assert.equal(attempt.sourceCallId, f.callId);
  assert.equal(attempt.newCallId, result.newCallId);
  assert.equal(attempt.status, 'created');
  assert.equal(attempt.id, result.recoveryAttemptId);
  await f.runtime.kick(f.root); await drain(f.runtime);
  assert.equal(f.host.delivered.length, oldMessages + 1);
  assert.equal(f.host.delivered.at(-1).message.assignment.callId, result.newCallId);
  const worker = f.runtime.roleMember(f.root, f.instanceId, 'Agent');
  await f.invoke(f.supervisor, 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Inspect actual environment first' }] } });
  const review = f.root.record.deliveries.find(delivery => delivery.callId === result.newCallId && delivery.assignment.purpose === 'review');
  assert.ok(review, 'new recovery work goes through the existing review gate');
  const seat = [...f.runtime.members.values()].find(member => member.role === 'Agent');
  assert.ok(seat, 'the declared Agent seat exists from provisioning');
  assert.equal(seat.busy, false, 'no work dispatched before review approval');
  // Real signed ModuleStore round trip, without changing shared state schema.
  await f.runtime.save(f.root); await f.runtime.dispose();
  const reopened = await f.roots.open('root');
  t.after(() => reopened.close());
  assert.deepEqual(reopened.record.recoveryAttempts, f.root.record.recoveryAttempts);
});

test('requires exact live native Coordinator authorization, enabled unpaused root and root ownership', async t => {
  const f = await fixture(t);
  await assert.rejects(f.recover({}, { agent: {}, signal: new AbortController().signal }), /Unauthorized/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.recover({}, { agent: f.root.coordinator.row.agent, signal: controller.signal }), /Unauthorized/);
  f.root.record.paused = true;
  await assert.rejects(f.recover(), /Unauthorized/);
  f.root.record.paused = false; f.root.record.enabled = false;
  await assert.rejects(f.recover(), /Unauthorized/);
  f.root.record.enabled = true;
  const foreign = f.root.registry.instantiate({ ownerId: 'another-supervisor', ownerGroupId: null, alias: 'foreign', module: f.root.registry.instance(f.instanceId).module });
  const foreignCall = f.root.registry.beginCall(foreign.id, 'another-supervisor', { objective: 'Private foreign objective' });
  f.root.registry.transition(foreignCall.id, 'another-supervisor', 'failed');
  await assert.rejects(f.recover({ sourceCallId: foreignCall.id }), /ownership/);
  await assert.rejects(f.recover({ targetInstanceId: foreign.id }), /ownership/);
  assert.equal(f.root.record.recoveryAttempts, undefined);
});

test('rejects unfinished and paused sources, busy targets and pending historical execution without cancelling', async t => {
  const f = await fixture(t);
  const { callId: activeId } = await f.invoke(f.root.coordinator, 'call_module', { instanceId: f.instanceId, objective: 'Still running' });
  await assert.rejects(f.recover({ sourceCallId: activeId }), /terminal/);
  await f.invoke(f.root.coordinator, 'pause_call', { callId: activeId });
  await assert.rejects(f.recover({ sourceCallId: activeId }), /terminal/);
  assert.equal(f.root.registry.callRecord(activeId).status, 'paused');
  await assert.rejects(f.recover(), /ready idle/);
  const targetInstanceId = await f.create('different-ready-team');
  const old = f.root.record.deliveries.find(delivery => delivery.callId === f.callId);
  const originalState = old.state; old.state = 'unconfirmed';
  await assert.rejects(f.recover({ targetInstanceId }), /settled.*deliveries/);
  assert.equal(old.state, 'unconfirmed'); old.state = originalState;
  f.supervisor.busy = true; f.supervisor.assignment = { callId: f.callId };
  await assert.rejects(f.recover({ targetInstanceId }), /no active/);
  f.supervisor.busy = false; f.supervisor.assignment = null;
  assert.equal(f.root.record.recoveryAttempts, undefined);
});

test('a native dispatch failure preserves any created call identity for explicit follow-up, not automatic retry', async t => {
  const f = await fixture(t);
  const executeTool = f.runtime.executeTool.bind(f.runtime);
  f.runtime.executeTool = async (...args) => { await executeTool(...args); throw new Error('Host failed after native dispatch'); };
  await assert.rejects(f.recover(), /Host failed/);
  const attempt = f.root.record.recoveryAttempts[0];
  assert.equal(attempt.status, 'failed');
  assert.ok(attempt.newCallId);
  assert.equal(f.root.registry.callRecord(attempt.newCallId).status, 'running');
  assert.equal(f.root.registry.callRecord(f.callId).status, 'succeeded');
  await assert.rejects(f.recover(), /ready idle/);
  assert.equal(f.root.record.recoveryAttempts.length, 1);
});

test('native typed input validation rejects missing, undeclared and malformed inputs; never copies original inputs', async t => {
  const f = await fixture(t, { requiredInput: true });
  const count = f.root.record.moduleCalls.length;
  await assert.rejects(f.recover(), /required|missing/i);
  await assert.rejects(f.recover({ inputs: { topic: 'valid', recovery: { oldCall: f.callId } } }), /unknown|undeclared/i);
  await assert.rejects(f.recover({ inputs: { topic: 12 } }), /string|type/i);
  assert.equal(f.root.record.moduleCalls.length, count);
  assert.equal(f.root.record.recoveryAttempts.length, 3);
  assert.ok(f.root.record.recoveryAttempts.every(attempt => attempt.status === 'failed' && attempt.newCallId === null));
  await assert.rejects(f.recover({ inputs: null }), /object/);
  await assert.rejects(f.recover({ objective: ' ' }), /nonempty/);
  await assert.rejects(f.recover({ surprise: true }), /unknown property/);
  const result = await f.recover({ inputs: { topic: 'human explicitly provided legal value' } });
  assert.deepEqual(f.root.registry.callRecord(result.newCallId).inputs, { topic: { kind: 'inline', value: 'human explicitly provided legal value' } });
});

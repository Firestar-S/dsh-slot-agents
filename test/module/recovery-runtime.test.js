import test from 'node:test';
import assert from 'node:assert/strict';
import { tempWorkspace } from '../support/temp.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

class Anchor {
  constructor() { this.values = new Map(); }
  async read(id) { return structuredClone(this.values.get(id) ?? null); }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
  async key() { return 'e'.repeat(64); }
}
function adapter() {
  const rows = new Map(), delivered = [];
  const make = async (options, existing) => {
    const agent = existing ?? { id: options.id, cancellations: [], cancel(reason) { this.cancellations.push(reason); } };
    const row = { agent, options, messages: [], async dispose() {} }; rows.set(agent.id, row); return row;
  };
  return { rows, delivered, setupExisting: (agent, options) => make(options, agent), createRole: make, resumeRole: make,
    followup(row, value) { const message = JSON.parse(value); row.messages.push(message); delivered.push({ id: row.agent.id, message }); }, async dispose() {} };
}
async function drain(runtime) {
  for (let pass = 0; pass < 100; pass++) {
    const jobs = [...runtime.operations, ...runtime.queues.values()]; if (!jobs.length) return;
    await Promise.all(jobs);
  }
  throw new Error('Runtime queues did not drain');
}
const end = { data: { reason: { kind: 'completed' } } };
const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function setup(t) {
  const workspace = await tempWorkspace('native-recovery-runtime-');
  const anchor = new Anchor(), key = 'e'.repeat(64), library = new AssetLibrary({ workspace });
  const rootModule = createSupervisedModuleSpec({ id: 'recovery-root' }); rootModule.positions.coordinator = { role: 'Coordinator' }; rootModule.entry = 'coordinator';
  const definition = createSupervisedModuleSpec({ id: 'recovery-team', tools: { allow: ['read'], deny: [] } });
  definition.interface.outputs = { answer: { type: 'string', required: true } }; definition.positions.worker.outputs = { answer: { type: 'string', required: true } };
  const entry = await library.put('modules', definition), agents = [], runtimes = [];
  const roots = { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key, anchor, module }), open: rootId => ModuleStore.open({ workspace, rootId, key, anchor }) };
  const start = async restore => {
    const host = adapter(), runtime = new ModuleRuntime({ on() { return () => {}; } }, { adapter: host, roots, library: () => library });
    agents.push(host); runtimes.push(runtime);
    await runtime.initialize({ id: 'root' }, restore ? undefined : rootModule, { restore }); await drain(runtime);
    return { runtime, root: runtime.root('root'), host };
  };
  t.after(async () => { for (const runtime of runtimes) { await drain(runtime); await runtime.dispose(); } });
  const invoke = async (h, member, name, args = {}, finish = true) => {
    const tool = member.row.options.tools.find(value => value.name === name); assert.ok(tool, `Missing ${member.role} tool ${name}`);
    const result = await tool.execute(args, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() {} });
    if (finish && member.role !== 'Coordinator') await h.runtime.afterTurn(member, end);
    await drain(h.runtime); return result;
  };
  const create = async (h, alias = 'team') => {
    const { instanceId } = await invoke(h, h.root.coordinator, 'instantiate_module', { module: exact(entry), alias });
    await invoke(h, h.runtime.members.get(h.root.record.rootProvisionerId), 'fulfill_provision');
    return instanceId;
  };
  const begin = async (h, instanceId) => invoke(h, h.root.coordinator, 'call_module', { instanceId, objective: 'Observe only, never replay effects' });
  const crashAndRestore = async h => { await h.runtime.save(h.root); await h.runtime.dispose(); return start(true); };
  return { start, invoke, create, begin, crashAndRestore };
}

test('restored sent Agent work becomes unconfirmed, never replayed, and explicit abandon records indeterminate', async t => {
  const f = await setup(t), live = await f.start(false), instanceId = await f.create(live), call = await f.begin(live, instanceId);
  const supervisor = live.runtime.roleMember(live.root, instanceId, 'Supervisor');
  const worker = live.runtime.roleMember(live.root, instanceId, 'Agent');
  await f.invoke(live, supervisor, 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Read external evidence once' }] } });
  await f.invoke(live, live.runtime.roleMember(live.root, instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const deliveryId = worker.deliveryId;
  assert.equal(live.root.record.deliveries.find(item => item.id === deliveryId).state, 'sent');
  const recovered = await f.crashAndRestore(live);
  assert.equal(recovered.root.record.paused, true);
  assert.equal(recovered.root.record.deliveries.find(item => item.id === deliveryId).state, 'unconfirmed');
  assert.equal(recovered.host.delivered.length, 0, 'restore never invokes model for sent work');
  const facts = await f.invoke(recovered, recovered.root.coordinator, 'inspect_recovery');
  assert.equal(facts.canResumeQueued, false);
  assert.ok(facts.unconfirmedDeliveries.some(item => item.deliveryId === deliveryId));
  await assert.rejects(f.invoke(recovered, recovered.root.coordinator, 'recover_root', { decision: 'resume-queued', reason: 'Cannot guess whether read executed' }), /Cannot resume|unconfirmed|unresolved/i);
  assert.equal(recovered.root.record.paused, true);
  const decision = await f.invoke(recovered, recovered.root.coordinator, 'recover_root', { decision: 'abandon-call', callId: call.callId, reason: 'User abandons uncertain execution; do not retry', confirmUserDecision: true });
  assert.equal(decision.externalEffectsRolledBack, false);
  assert.equal(recovered.root.registry.callRecord(call.callId).status, 'indeterminate');
  assert.equal(recovered.root.registry.instance(instanceId).status, 'idle');
  assert.equal(recovered.root.record.deliveries.find(item => item.id === deliveryId).state, 'cancelled');
  assert.equal(recovered.root.record.deliveries.some(item => item.id === deliveryId && item.state === 'queued'), false);
  assert.equal(recovered.host.delivered.filter(item => item.id === worker.id).length, 0);
  const staleWorker = recovered.runtime.members.get(worker.id), submit = staleWorker.row.options.tools.find(tool => tool.name === 'submit_result');
  await assert.rejects(submit.execute({ outputs: { answer: 'late stale result' } }, { agent: staleWorker.row.agent, signal: new AbortController().signal }), /Unauthorized/);
  assert.equal(recovered.root.record.paused, false, 'unpause follows fresh clean recovery inspection');
  await recovered.runtime.afterTurn(staleWorker, { data: { reason: { kind: 'cancelled' } } }); await drain(recovered.runtime);
  assert.equal(recovered.root.record.paused, false, 'late turn-end after abandoned assignment cannot pause a recovered root again');
  assert.equal(recovered.root.record.deliveries.find(item => item.id === deliveryId).state, 'cancelled', 'late event cannot rewrite cancelled delivery');
  const finalFacts = await f.invoke(recovered, recovered.root.coordinator, 'inspect_recovery');
  assert.equal(finalFacts.canResumeQueued, true); assert.deepEqual(finalFacts.unconfirmedDeliveries, []);
});

test('abandon-call without explicit human confirmation is rejected before mutation', async t => {
  const f = await setup(t), live = await f.start(false), instanceId = await f.create(live), call = await f.begin(live, instanceId);
  const supervisor = live.runtime.roleMember(live.root, instanceId, 'Supervisor');
  const worker = live.runtime.roleMember(live.root, instanceId, 'Agent');
  await f.invoke(live, supervisor, 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Read external evidence once' }] } });
  await f.invoke(live, live.runtime.roleMember(live.root, instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const recovered = await f.crashAndRestore(live);
  await assert.rejects(f.invoke(recovered, recovered.root.coordinator, 'recover_root',
    { decision: 'abandon-call', callId: call.callId, reason: 'Model tries to abandon without asking' }), /explicit human decision/);
  assert.equal(recovered.root.registry.callRecord(call.callId).status, 'running');
  const decision = await f.invoke(recovered, recovered.root.coordinator, 'recover_root',
    { decision: 'abandon-call', callId: call.callId, reason: 'User explicitly chose to abandon', confirmUserDecision: true });
  assert.equal(decision.externalEffectsRolledBack, false);
  assert.equal(recovered.root.registry.callRecord(call.callId).status, 'indeterminate');
});

test('queued-only restore resumes exactly queued review once, never replays acknowledged Supervisor turn', async t => {
  const f = await setup(t), live = await f.start(false), instanceId = await f.create(live), call = await f.begin(live, instanceId);
  const supervisor = live.runtime.roleMember(live.root, instanceId, 'Supervisor');
  const worker = live.runtime.roleMember(live.root, instanceId, 'Agent');
  const submit = supervisor.row.options.tools.find(tool => tool.name === 'submit_plan');
  await submit.execute({ operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Read once after recovery' }] } }, { agent: supervisor.row.agent, signal: new AbortController().signal });
  live.root.record.paused = true; live.root.record.pauseReason = 'Host stopped before queued review handoff';
  await live.runtime.afterTurn(supervisor, end); await drain(live.runtime);
  const queued = live.root.record.deliveries.find(item => item.callId === call.callId && item.state === 'queued');
  assert.ok(queued);
  const acknowledged = live.root.record.deliveries.find(item => item.sessionId === supervisor.id && item.callId === call.callId);
  assert.equal(acknowledged.state, 'acknowledged');
  const recovered = await f.crashAndRestore(live);
  assert.equal(recovered.host.delivered.length, 0);
  const facts = await f.invoke(recovered, recovered.root.coordinator, 'inspect_recovery');
  assert.equal(facts.canResumeQueued, true);
  await f.invoke(recovered, recovered.root.coordinator, 'recover_root', { decision: 'resume-queued', reason: 'Resume only delivery that never crossed host boundary' });
  assert.equal(recovered.root.record.paused, false);
  assert.equal(recovered.host.delivered.length, 1);
  assert.equal(recovered.host.delivered[0].id, queued.sessionId);
  assert.equal(recovered.host.delivered.filter(item => item.id === supervisor.id).length, 0);
  assert.equal(recovered.root.record.deliveries.find(item => item.id === acknowledged.id).state, 'acknowledged');
  assert.equal(recovered.root.record.deliveries.find(item => item.id === queued.id).state, 'sent');
  await recovered.runtime.kick(recovered.root); await drain(recovered.runtime);
  assert.equal(recovered.host.delivered.length, 1, 'queued delivery sends at most once without another exact handoff');
});

test('paused recovery tools require exact Coordinator identity and ordinary management stays denied', async t => {
  const f = await setup(t), live = await f.start(false), instanceId = await f.create(live);
  await f.begin(live, instanceId);
  const recovered = await f.crashAndRestore(live), coordinator = recovered.root.coordinator;
  const inspect = coordinator.row.options.tools.find(tool => tool.name === 'inspect_recovery');
  assert.ok(inspect);
  await assert.rejects(inspect.execute({}, { agent: {}, signal: new AbortController().signal }), /Unauthorized/);
  await assert.rejects(f.invoke(recovered, coordinator, 'call_module', { instanceId, objective: 'No business execution while paused' }), /Unauthorized/);
  const supervisor = recovered.runtime.roleMember(recovered.root, instanceId, 'Supervisor');
  assert.equal(supervisor.row.options.tools.some(tool => tool.name === 'recover_root'), false);
  await assert.rejects(f.invoke(recovered, coordinator, 'recover_root', { decision: 'abandon-call', callId: 'unknown', reason: 'Must select actual exact call' }), /exact root-owned|Unknown/i);
  assert.equal(recovered.root.record.paused, true);
  assert.equal(recovered.host.delivered.length, 0);
});

test('abandoning one uncertain call cannot unpause while another exact sibling remains unconfirmed', async t => {
  const f = await setup(t), live = await f.start(false);
  const firstId = await f.create(live, 'first'), secondId = await f.create(live, 'second');
  const first = await f.begin(live, firstId), second = await f.begin(live, secondId);
  const recovered = await f.crashAndRestore(live);
  assert.equal(recovered.host.delivered.length, 0);
  const firstDecision = await f.invoke(recovered, recovered.root.coordinator, 'recover_root', { decision: 'abandon-call', callId: first.callId, reason: 'Abandon only first uncertain execution', confirmUserDecision: true });
  assert.equal(firstDecision.externalEffectsRolledBack, false);
  assert.equal(recovered.root.registry.callRecord(first.callId).status, 'indeterminate');
  assert.equal(recovered.root.registry.callRecord(second.callId).status, 'running');
  assert.equal(recovered.root.record.paused, true, 'remaining sibling uncertainty keeps business execution gated');
  const facts = await f.invoke(recovered, recovered.root.coordinator, 'inspect_recovery');
  assert.ok(facts.unconfirmedDeliveries.some(item => item.callId === second.callId));
  assert.equal(facts.canResumeQueued, false);
  const secondDecision = await f.invoke(recovered, recovered.root.coordinator, 'recover_root', { decision: 'abandon-call', callId: second.callId, reason: 'User also abandons second uncertain call', confirmUserDecision: true });
  assert.equal(secondDecision.externalEffectsRolledBack, false);
  assert.equal(recovered.root.registry.callRecord(second.callId).status, 'indeterminate');
  assert.equal(recovered.root.record.paused, false);
  assert.equal(recovered.host.delivered.length, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { createSupervisedModuleSpec, normalizeModuleSpec } from '../../src/module/spec.js';
import { tempWorkspace } from '../support/temp.js';

class MemoryAnchor {
  constructor() { this.values = new Map(); }
  async read(id) { return structuredClone(this.values.get(id) ?? null); }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
  async key() { return 'a'.repeat(64); }
}

/** Host boundary only: role session identities and independent message histories. */
function mockAdapter() {
  const rows = new Map(), messages = [], disposed = [];
  const make = async (options, existing) => {
    const agent = existing ?? { id: options.id, cancellations: [], cancel(reason) { this.cancellations.push(reason); } };
    const row = { agent, options, messages: [], disposed: false, async dispose() { this.disposed = true; disposed.push(agent.id); } };
    rows.set(agent.id, row); return row;
  };
  return {
    rows, messages, disposed,
    setupExisting: (agent, options) => make(options, agent),
    createRole: options => make(options),
    resumeRole: options => make(options),
    setNativeTools(row, names) { (row.nativeScopes ??= []).push([...names]); row.nativeAllowed = [...names]; },
    followup(row, text) { const value = JSON.parse(text); row.messages.push(value); messages.push({ id: row.agent.id, value }); },
    async dispose() {},
  };
}

async function drain(runtime) {
  // Await actual managed work, not timers or model polling.
  for (let pass = 0; pass < 100; pass++) {
    const work = [...runtime.operations, ...runtime.queues.values()];
    if (!work.length) return;
    await Promise.all(work);
  }
  throw new Error('Runtime did not drain its managed queues');
}
const latestMessage = member => member.row.messages.at(-1);
const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const completed = { data: { reason: { kind: 'completed' } } };

async function harness(t, { configure, configureRestoreAdapter } = {}) {
  const workspace = await tempWorkspace('module-runtime-test-');
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {});
  });
  const anchor = new MemoryAnchor(), key = 'a'.repeat(64), adapter = mockAdapter();
  const library = new AssetLibrary({ workspace });
  const module = createSupervisedModuleSpec({ id: 'worker-team', tools: { allow: ['read'], deny: [] } });
  module.interface.inputs = {
    scope: { type: 'string', required: true, binding: 'instance' },
    question: { type: 'string', required: true, binding: 'call' },
  };
  module.interface.outputs = { answer: { type: 'object', required: true, schema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false } } };
  module.positions.worker.consumes = ['scope', 'question'];
  module.positions.supervisor.consumes = ['scope', 'question'];
  module.positions.worker.outputs = structuredClone(module.interface.outputs);
  if (configure) await configure(module, library);
  const entry = await library.put('modules', module);
  const rootModule = createSupervisedModuleSpec({ id: 'root-team' });
  rootModule.positions.coordinator = { role: 'Coordinator' }; rootModule.entry = 'coordinator';
  const roots = {
    initialize: (rootId, _agent, definition) => ModuleStore.initialize({ workspace, rootId, key, anchor, module: definition }),
    open: rootId => ModuleStore.open({ workspace, rootId, key, anchor }),
  };
  const runtime = new ModuleRuntime({ on() { return () => {}; } }, { adapter, roots, library: () => library });
  cleanups.push(async () => { await drain(runtime); await runtime.dispose(); });
  await runtime.initialize({ id: 'root' }, normalizeModuleSpec(rootModule));
  await drain(runtime);
  const root = runtime.root('root');
  const invoke = async (member, name, args = {}, { end = true } = {}) => {
    const tool = member.row.options.tools.find(item => item.name === name);
    assert.ok(tool, `${member.role} exposes ${name}`);
    const result = await tool.execute(args, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() {} });
    if (end && member !== root.coordinator) await runtime.afterTurn(member, completed);
    await drain(runtime);
    // The default module policy runs an independent post-stage report review.
    // Business-flow tests approve it explicitly; verification tests call the
    // Reviewer directly.
    if (name === 'submit_report' && member.role === 'Supervisor' && result?.status === 'verifying') {
      const instanceId = root.registry.callRecord(result.callId).instanceId;
      const reviewer = runtime.roleMember(root, instanceId, 'Reviewer');
      const reviewTool = reviewer.row.options.tools.find(item => item.name === 'submit_review');
      await reviewTool.execute({ verdict: 'approve', feedback: 'Post-stage verification approved' },
        { agent: reviewer.row.agent, signal: new AbortController().signal, concludeTurn() {} });
      await runtime.afterTurn(reviewer, completed);
      await drain(runtime);
    }
    assert.equal(root.record.paused, false, root.record.pauseReason ?? 'runtime unexpectedly paused');
    return result;
  };
  const role = (instanceId, name) => runtime.roleMember(root, instanceId, name);
  const planWork = (member, instanceId, steps, input = {}, options = {}) => {
    const worker = role(instanceId, 'Agent');
    assert.ok(worker, 'an Agent seat is required');
    return invoke(member, 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps, ...input } }, options);
  };
  const instantiate = async (alias, scope) => {
    const result = await invoke(root.coordinator, 'instantiate_module', { module: exact(entry), alias, bindings: { scope } });
    const provisioner = runtime.members.get(root.record.rootProvisionerId);
    assert.equal(provisioner.busy, true);
    assert.equal(provisioner.assignment.operation, 'instantiate');
    assert.equal(root.registry.instance(result.instanceId).status, 'creating');
    await invoke(provisioner, 'fulfill_provision');
    assert.equal(root.registry.instance(result.instanceId).status, 'idle');
    assert.ok(role(result.instanceId, 'Supervisor'));
    assert.ok(role(result.instanceId, 'Reviewer'));
    assert.ok(role(result.instanceId, 'Provisioner'));
    const declaredAgents = Object.values(module.positions).filter(position => position.role === 'Agent').length;
    assert.equal(runtime.instanceSessions(root, result.instanceId).filter(member => member.role === 'Agent').length, declaredAgents, 'every declared Agent position is seated at provisioning');
    return result.instanceId;
  };
  const runCall = async (instanceId, question, answer, { readOnly = false } = {}) => {
    const result = await invoke(root.coordinator, 'call_module', { instanceId, objective: `Answer ${question}`, inputs: { question }, acceptance: ['Return truthful typed answer'], ...(readOnly ? { readOnly: true } : {}) });
    const supervisor = role(instanceId, 'Supervisor'), reviewer = role(instanceId, 'Reviewer'), provisioner = role(instanceId, 'Provisioner');
    assert.equal(supervisor.busy, true);
    assert.equal(supervisor.assignment.callId, result.callId);
    assert.equal(latestMessage(supervisor).inputs.question.value, question);
    await planWork(supervisor, instanceId, [{ objective: 'Read assigned inputs and answer' }]);
    assert.equal(reviewer.busy, true);
    assert.equal(reviewer.assignment.callId, result.callId);
    assert.equal(provisioner.busy, false, 'idle declared seats need no hiring round');
    await invoke(reviewer, 'submit_review', { verdict: 'approve', feedback: 'Matches the exact requested work' });
    const worker = runtime.instanceSessions(root, instanceId).find(member => member.role === 'Agent');
    assert.ok(worker, 'the declared Agent seat exists before the call');
    assert.equal(worker.busy, true);
    assert.deepEqual(worker.row.options.nativeTools, (module.positions.worker.tools.allow ?? []).filter(name => ['read', 'glob', 'grep', 'write', 'edit', 'bash'].includes(name)));
    assert.equal(latestMessage(worker).assignment.callId, result.callId);
    await invoke(worker, 'submit_result', { outputs: { answer: { text: answer } }, summary: 'Observed result', evidence: [{ kind: 'test', question }] });
    const staleResult = worker.row.options.tools.find(tool => tool.name === 'submit_result');
    await assert.rejects(staleResult.execute({ outputs: { answer: { text: 'late replacement' } } }, { agent: worker.row.agent, signal: new AbortController().signal }), /Unauthorized/);
    assert.equal(supervisor.busy, true);
    assert.equal(latestMessage(supervisor).inputs.workResult.outputs.answer.value.text, answer);
    await invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
    await invoke(supervisor, 'submit_report', { outputs: { answer: { text: answer } }, summary: 'Final answer', evidence: [{ kind: 'worker-result', agentId: worker.id }] });
    const call = root.registry.callRecord(result.callId);
    assert.equal(call.status, 'succeeded');
    assert.equal(call.acceptance, 'pending');
    assert.equal(root.registry.instance(instanceId).status, 'idle');
    assert.throws(() => root.registry.output(call.id), /not consumable/);
    assert.equal(root.coordinator.row.messages.at(-1).callId, result.callId);
    await invoke(root.coordinator, 'accept_output', { callId: call.id, decision: 'accept' });
    assert.equal(root.registry.output(call.id).outputs.answer.value.text, answer);
    return { callId: call.id, worker, supervisor };
  };
  const restore = async () => {
    await drain(runtime); await runtime.dispose();
    const restoredAdapter = mockAdapter();
    if (configureRestoreAdapter) configureRestoreAdapter(restoredAdapter);
    const restoredRuntime = new ModuleRuntime({ on() { return () => {}; } }, { adapter: restoredAdapter, roots, library: () => library });
    cleanups.push(async () => { await drain(restoredRuntime); await restoredRuntime.dispose(); });
    await restoredRuntime.initialize({ id: 'root' }, undefined, { restore: true });
    await drain(restoredRuntime);
    return { runtime: restoredRuntime, root: restoredRuntime.root('root'), adapter: restoredAdapter };
  };
  return { runtime, root, workspace, anchor, adapter, entry, library, invoke, role, planWork, instantiate, runCall, restore };
}

test('Supervisor publishes one nonterminal preview; verified report retains gaps and advice across reload', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('preview', 'alpha');
  const { callId } = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Preview', inputs: { question: 'preview' } });
  const supervisor = h.role(instanceId, 'Supervisor');
  await h.planWork(supervisor, instanceId, [{ objective: 'Prepare the local preview' }]);
  await h.invoke(h.role(instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve', feedback: 'Valid' });
  const { writeFile } = await import('node:fs/promises');
  await writeFile(`${h.workspace}/preview.html`, 'example');
  await h.invoke(h.role(instanceId, 'Agent'), 'submit_result', { outputs: { answer: { text: 'private detail' } }, artifacts: ['preview.html'] });
  const args = { path: 'preview.html', version: 'V2', summary: 'First preview', verificationGap: 'No browser test' };
  const publish = input => h.invoke(supervisor, 'publish_preview', input, { end: false });
  await assert.rejects(publish({ ...args, path: '../outside' }), /workspace/);
  assert.equal((await publish(args)).continueTurn, true);
  assert.equal((await publish({ ...args, path: './preview.html' })).duplicate, true);
  assert.equal(supervisor.submitted, false);
  assert.equal(h.root.coordinator.row.messages.filter(m => m.purpose === 'module-preview').length, 1);
  assert.equal(h.root.record.requests.length, 0);
  assert.equal(h.root.registry.callRecord(callId).status, 'running');
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  const notes = { nextAction: 'Director decision', verificationGap: args.verificationGap };
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'private detail' } }, summary: 'Ready', artifacts: ['preview.html'], ...notes });
  const notice = latestMessage(h.root.coordinator);
  assert.equal(notice.result.nextAction, notes.nextAction);
  assert.equal(notice.result.summary, 'Ready');
  assert.equal(notice.result.verificationGap, args.verificationGap);
  assert.deepEqual(notice.result.artifacts, ['preview.html']);
  assert.doesNotMatch(JSON.stringify(notice), /private detail/);
  const restored = (await h.restore()).root.registry.callRecord(callId);
  assert.equal(restored.result.nextAction, notes.nextAction);
  assert.equal(restored.previews.length, 1);
  assert.equal(restored.acceptance, 'pending');
});

test('readOnly work narrows the Agent native tools to the reviewed executionTools', async t => {
  const h = await harness(t, { configure: async module => { module.positions.worker.tools = { allow: ['read', 'write'], deny: [] }; } });
  const instanceId = await h.instantiate('readonly', 'alpha');
  const { worker, callId } = await h.runCall(instanceId, 'read-only', 'alpha-readonly', { readOnly: true });
  assert.equal(h.root.registry.callRecord(callId).readOnly, true);
  assert.deepEqual(worker.row.nativeScopes.at(-1), ['read'], 'the Agent sees only the signed read-only execution tools');
});

test('native root instantiates, runs signed reviewed work, accepts outputs and reuses isolated module instances', async t => {
  const h = await harness(t);
  const first = await h.instantiate('first', 'alpha');
  const firstSessions = h.runtime.instanceSessions(h.root, first).map(member => member.id);
  const one = await h.runCall(first, 'one', 'alpha-one');
  const witnessView = await h.invoke(h.root.coordinator, 'inspect_call', { callId: one.callId });
  assert.equal(witnessView.witness.sessionId, one.worker.id, 'inspect_call exposes the durable witness seat');
  assert.equal(witnessView.witness.position, 'worker');
  const two = await h.runCall(first, 'two', 'alpha-two');
  assert.equal(two.worker.id, one.worker.id, 'the same declared seat carries the second work round');
  const listed = await h.invoke(h.root.coordinator, 'list_active_tasks');
  assert.ok(listed.tasks.every(task => ['active', 'awaiting-acceptance', 'complete'].includes(task.status)));
  assert.ok(listed.tasks.every(task => Number.isInteger(task.openCalls) && Number.isInteger(task.awaitingAcceptance)));
  assert.notEqual(one.callId, two.callId);
  assert.equal(one.supervisor.id, two.supervisor.id, 'same instance retains its own Supervisor session');
  assert.equal(h.root.registry.callRecord(one.callId).result.outputs.answer.value.text, 'alpha-one');
  assert.equal(h.root.registry.callRecord(two.callId).inputs.scope.value, 'alpha');
  const second = await h.instantiate('second', 'beta');
  assert.notEqual(second, first);
  assert.deepEqual(h.root.registry.instance(first).moduleRef, h.root.registry.instance(second).moduleRef);
  const three = await h.runCall(second, 'three', 'beta-three');
  assert.notEqual(three.supervisor.id, one.supervisor.id);
  assert.equal(h.root.registry.callRecord(three.callId).inputs.scope.value, 'beta');
  assert.equal(three.supervisor.row.messages.some(message => JSON.stringify(message).includes('alpha-one')), false, 'sibling session never receives first instance context');
  assert.equal(h.root.registry.callRecord(one.callId).result.outputs.answer.value.text, 'alpha-one');
  const retiringSessions = h.runtime.instanceSessions(h.root, first).map(member => member.id);
  const result = await h.invoke(h.root.coordinator, 'dispose_instance', { instanceId: first });
  assert.equal(result.status, 'retired');
  assert.equal(h.root.registry.instance(first).status, 'retired');
  assert.equal(h.root.registry.instance(second).status, 'idle');
  for (const id of [...firstSessions, ...retiringSessions]) assert.equal(h.adapter.rows.get(id).disposed, true);
  assert.equal(h.runtime.instanceSessions(h.root, first).length, 0);
  assert.equal(h.role(second, 'Supervisor').row.disposed, false);
  await assert.rejects(h.invoke(h.root.coordinator, 'call_module', { instanceId: first, objective: 'No late call', inputs: { question: 'late' } }), /retired/);
});

test('instance call serialization, immutable instance bindings and stale execution tools fail closed', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('serial', 'fixed');
  await assert.rejects(h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Cannot replace', inputs: { scope: 'replacement', question: 'q' } }), /instance-bound/);
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'First call', inputs: { question: 'q' } });
  const queued = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Concurrent call', inputs: { question: 'q2' } });
  assert.equal(queued.status, 'queued');
  await assert.rejects(h.invoke(h.root.coordinator, 'dispose_instance', { instanceId }), /Settle|queued/);
  const supervisor = h.role(instanceId, 'Supervisor');
  const submit = supervisor.row.options.tools.find(tool => tool.name === 'submit_plan');
  await assert.rejects(submit.execute({ operation: 'work', target: { agentId: 'any' }, input: { steps: [{ objective: 'spoof' }] } }, { agent: {}, signal: new AbortController().signal }), /Unauthorized/);
  assert.equal(h.root.registry.callRecord(call.callId).status, 'running');
  assert.equal(h.root.record.paused, false);
});

test('typed Agent and module output schemas reject missing or malformed values before completion', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('typed', 'typed-scope');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Typed output', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor');
  await h.planWork(supervisor, instanceId, [{ objective: 'Return answer' }]);
  await h.invoke(h.role(instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  await assert.rejects(h.invoke(worker, 'submit_result', { outputs: {} }), /missing required/);
  await assert.rejects(h.invoke(worker, 'submit_result', { outputs: { answer: { text: 3 } } }), /schema/);
  assert.equal(worker.busy, true);
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'valid' } } });
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  await assert.rejects(h.invoke(supervisor, 'submit_report', { outputs: {} }), /missing required/);
  assert.equal(h.root.registry.callRecord(call.callId).status, 'running');
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'valid final' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
  await h.invoke(h.root.coordinator, 'accept_output', { callId: call.callId, decision: 'reject', reason: 'Caller requires more evidence' });
  assert.equal(h.root.registry.callRecord(call.callId).acceptance, 'rejected');
  assert.equal(h.root.registry.callRecord(call.callId).result.outputs.answer.value.text, 'valid final');
});

test('role projections withhold unconsumed values and arbitrary skill instructions from Reviewer', async t => {
  const secret = 'UNCONSUMED_SECRET_c34f';
  const skillText = 'UNTRUSTED_SKILL_INSTRUCTIONS_83ad';
  const h = await harness(t, { configure: async (module, library) => {
    const skill = await library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'projection-skill', context: skillText, tools: {} });
    module.interface.inputs.secret = { type: 'string', default: secret };
    module.interface.inputs.knowledge = { type: 'skill', binding: 'instance', default: exact(skill) };
    module.positions.worker.consumes.push('knowledge');
  } });
  const instanceId = await h.instantiate('projection', 'scope');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Read declared data only', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor'), reviewer = h.role(instanceId, 'Reviewer');
  assert.equal(JSON.stringify(latestMessage(supervisor)).includes(secret), false, 'Supervisor receives only consumed inputs');
  await h.planWork(supervisor, instanceId, [{ objective: 'Use declared skill' }]);
  const reviewed = JSON.stringify(latestMessage(reviewer));
  assert.equal(reviewed.includes(secret), false, 'Reviewer sees no unrelated secret input');
  assert.equal(reviewed.includes(skillText), false, 'Reviewer sees capability evidence, not skill instructions');
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  assert.equal(JSON.stringify(latestMessage(worker)).includes(secret), false, 'Agent receives only declared consumed ports');
  assert.equal(JSON.stringify(latestMessage(worker)).includes(skillText), true, 'Agent receives consumed skill context');
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'narrow output' } } });
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  assert.equal(JSON.stringify(latestMessage(supervisor)).includes(secret), false, 'Supervisor result continuation does not regain unconsumed original inputs');
  assert.equal(JSON.stringify(latestMessage(supervisor)).includes(skillText), false, 'Supervisor result continuation does not gain worker skill instructions');
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'narrow output' } } });
});

test('retirement removes live role identities and restore never resurrects disposed group sessions', async t => {
  const h = await harness(t);
  const retired = await h.instantiate('retired', 'old');
  const retiredIds = h.runtime.instanceSessions(h.root, retired).map(member => member.id);
  const idle = await h.instantiate('idle', 'live');
  const idleIds = h.runtime.instanceSessions(h.root, idle).map(member => member.id);
  await h.invoke(h.root.coordinator, 'dispose_instance', { instanceId: retired });
  for (const id of retiredIds) assert.equal(h.runtime.isRoleSession(id), false, 'retired session is no longer admitted as live role');
  const restored = await h.restore();
  assert.equal(restored.root.record.paused, false);
  assert.equal(restored.root.registry.instance(retired).status, 'retired');
  assert.equal(restored.root.registry.instance(idle).status, 'idle');
  for (const id of retiredIds) {
    assert.equal(restored.runtime.members.has(id), false);
    assert.equal(restored.adapter.rows.has(id), false);
    assert.equal(restored.runtime.isRoleSession(id), false);
  }
  for (const id of idleIds) assert.equal(restored.runtime.members.has(id), true, 'idle group identity resumed');
  const coordinator = restored.root.coordinator;
  const tool = coordinator.row.options.tools.find(item => item.name === 'call_module');
  const call = await tool.execute({ instanceId: idle, objective: 'After restore', inputs: { question: 'new' } }, { agent: coordinator.row.agent, signal: new AbortController().signal });
  await drain(restored.runtime);
  assert.equal(restored.root.registry.callRecord(call.callId).status, 'running');
  assert.equal(restored.runtime.roleMember(restored.root, idle, 'Supervisor').busy, true);
});

test('runtime native authorization keeps explicit deny authoritative despite allow overlap', async t => {
  const h = await harness(t, { configure: async module => { module.positions.worker.tools = { allow: ['read', 'bash'], deny: ['bash'] }; } });
  const instanceId = await h.instantiate('denied', 'fixed');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Read only', inputs: { question: 'q' } });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Read' }]);
  await h.invoke(h.role(instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent'), task = h.root.ledger.getTask(worker.assignment.taskId);
  assert.deepEqual(worker.row.options.nativeTools, ['read']);
  // Simulate a stale/overbroad reviewed capability list: host deny remains final.
  task.definition.context.executionTools.push('bash');
  const exec = { agent: worker.row.agent, signal: new AbortController().signal };
  assert.equal(h.runtime.authorized(h.root, worker, 'bash', exec), false);
  assert.equal(h.runtime.authorized(h.root, worker, 'read', exec), true);
});

test('clarification request routes to owner and resumes only original Agent assignment', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('requests', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Clarify then answer', inputs: { question: 'q' } });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Ask if needed' }]);
  await h.invoke(h.role(instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent'), originalAssignment = structuredClone(worker.assignment);
  const request = await h.invoke(worker, 'submit_request', { type: 'clarification', reason: 'Which evidence matters?', options: ['Use original evidence'] });
  const supervisor = h.role(instanceId, 'Supervisor');
  assert.equal(supervisor.busy, true);
  assert.equal(latestMessage(supervisor).inputs.request.requestId, request.requestId);
  await assert.rejects(h.invoke(h.root.coordinator, 'resolve_request', { requestId: request.requestId, decision: 'spoof' }), /not addressed/);
  await h.invoke(supervisor, 'resolve_request', { requestId: request.requestId, decision: 'use-original', note: 'Continue under existing scope' });
  assert.equal(worker.busy, true);
  assert.deepEqual(worker.assignment, originalAssignment);
  assert.equal(latestMessage(worker).purpose, 'response');
  assert.equal(latestMessage(worker).decision, 'use-original');
  assert.equal(h.root.record.requests.find(item => item.id === request.requestId).status, 'resolved');
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'clarified' } } });
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'clarified' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('packaged skill implementation is disclosed in review then authorized only for exact execution', async t => {
  const h = await harness(t, { configure: async (module, library) => {
    const skill = await library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'echo-skill', context: 'Echo the supplied text using the declared tool.', tools: { echo: { description: 'Echo JSON text', entry: 'echo.mjs', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false }, outputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false } } } }, { files: { 'echo.mjs': 'let text=""; for await (const part of process.stdin) text+=part; const input=JSON.parse(text); process.stdout.write(JSON.stringify({text:input.text}));\n' } });
    module.interface.inputs.skill = { type: 'skill', required: true, binding: 'instance', default: exact(skill) };
    module.positions.worker.consumes.push('skill');
  } });
  const instanceId = await h.instantiate('packaged', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Use the packaged echo tool', inputs: { question: 'echo' } });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Call disclosed echo tool' }]);
  const reviewer = h.role(instanceId, 'Reviewer'), reviewed = latestMessage(reviewer);
  const executionTools = reviewed.inputs.definition.context.executionTools;
  const packageName = executionTools.find(name => name.includes('echo'));
  assert.ok(packageName, 'generated skill tool name disclosed before review');
  assert.equal(JSON.stringify(reviewed).includes('Echo the supplied text using the declared tool.'), false, 'review sees capability not skill instruction');
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  const tool = worker.row.options.tools.find(item => item.name === packageName);
  assert.ok(tool, 'exact reviewed package tool materialized');
  const exec = { agent: worker.row.agent, signal: new AbortController().signal };
  assert.deepEqual(await tool.execute({ text: 'observed' }, exec), { text: 'observed' });
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'observed' } } });
  await assert.rejects(tool.execute({ text: 'late' }, exec), /authoriz|stale/i);
  const observedSupervisor = h.role(instanceId, 'Supervisor');
  await h.invoke(observedSupervisor, 'accept_work', { taskId: latestMessage(observedSupervisor).inputs.workId, decision: 'accept' }, { end: false });
  await h.invoke(observedSupervisor, 'submit_report', { outputs: { answer: { text: 'observed' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

for (const readOnly of [false, true]) test(`independent tool exact reference reaches authorized Agent only: readOnly=${readOnly}`, async t => {
  const h = await harness(t, { configure: async (module, library) => {
    const tool = await library.put('tools', { format: 'slot-agents/tool', version: 1, id: 'counter', description: 'Count text', entry: 'count.mjs',
      inputSchema: { type: 'object', required: ['text'] }, outputSchema: { type: 'object', required: ['count'] } },
    { files: { 'count.mjs': 'let s="";for await(const c of process.stdin)s+=c;console.log(JSON.stringify({count:JSON.parse(s).text.length}))' } });
    module.tools = { count_text: { source: 'library', ref: exact(tool) } };
    module.positions.worker.tools.allow.push('count_text');
  } });
  const instanceId = await h.instantiate('counter', 'fixed');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Count', inputs: { question: 'abc' }, readOnly });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Count characters' }]);
  const reviewer = h.role(instanceId, 'Reviewer');
  const plan = latestMessage(reviewer).inputs.definition.context;
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  const tool = worker.packageTools.find(item => item.name.includes('count_text'));
  assert.equal(plan.executionTools.includes(tool.name), !readOnly);
  const result = tool.execute({ text: 'abc' }, { agent: worker.row.agent, signal: new AbortController().signal });
  if (readOnly) await assert.rejects(result, /Unauthorized package tool/);
  else assert.match(JSON.stringify(await result), /count.*3/);
});

test('readOnly call excludes the instance-bound skill script from review, dispatch and actual execution', async t => {
  const h = await harness(t, { configure: async (module, library) => {
    const skill = await library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'readonly-echo-skill', context: 'Echo the supplied text using the declared tool.', tools: { echo: { description: 'Echo JSON text', entry: 'echo.mjs', inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false }, outputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false } } } }, { files: { 'echo.mjs': 'let text=""; for await (const part of process.stdin) text+=part; const input=JSON.parse(text); process.stdout.write(JSON.stringify({text:input.text}));\n' } });
    module.interface.inputs.skill = { type: 'skill', required: true, binding: 'instance', default: exact(skill) };
    module.positions.worker.consumes.push('skill');
  } });
  const instanceId = await h.instantiate('readonly-package', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Read-only packaged echo', inputs: { question: 'echo' }, readOnly: true });
  const positions = latestMessage(h.role(instanceId, 'Supervisor')).inputs.positions;
  assert.deepEqual(positions.find(position => position.role === 'Agent').packageTools, []);
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Answer without scripts' }]);
  const reviewer = h.role(instanceId, 'Reviewer'), reviewed = latestMessage(reviewer);
  const executionTools = reviewed.inputs.definition.context.executionTools;
  assert.ok(!executionTools.some(name => name.includes('echo')));
  assert.ok(!executionTools.includes('write') && !executionTools.includes('bash'), 'native write tools stay excluded');
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  const tool = worker.packageTools.find(item => item.name.includes('echo'));
  assert.ok(tool, 'the instance still owns the script');
  const exec = { agent: worker.row.agent, signal: new AbortController().signal };
  await assert.rejects(tool.execute({ text: 'must not run' }, exec), /Unauthorized package tool/);
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'observed' } } });
  const supervisor = h.role(instanceId, 'Supervisor');
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'observed' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('review rejection permits a fresh plan without premature execution, reporting or context leakage', async t => {
  const secret = 'REJECT_PATH_SECRET_42fa';
  const h = await harness(t, { configure: async module => { module.interface.inputs.secret = { type: 'string', default: secret }; } });
  const instanceId = await h.instantiate('revisions', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Review then revise', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor'), reviewer = h.role(instanceId, 'Reviewer'), provisioner = h.role(instanceId, 'Provisioner');
  const first = await h.planWork(supervisor, instanceId, [{ objective: 'First proposed work' }], {}, { end: false });
  const report = supervisor.row.options.tools.find(tool => tool.name === 'submit_report');
  await assert.rejects(report.execute({ outputs: { answer: { text: 'early' } } }, { agent: supervisor.row.agent, signal: new AbortController().signal }), /Unauthorized|before.*work/);
  await h.runtime.afterTurn(supervisor, completed); await drain(h.runtime);
  assert.equal(reviewer.busy, true);
  assert.equal(provisioner.busy, false);
  const review = reviewer.row.options.tools.find(tool => tool.name === 'submit_review');
  const exec = { agent: reviewer.row.agent, signal: new AbortController().signal };
  await review.execute({ verdict: 'reject', feedback: 'Plan needs a concrete evidence step' }, exec);
  await assert.rejects(review.execute({ verdict: 'approve' }, exec), /Unauthorized/);
  await h.runtime.afterTurn(reviewer, completed); await drain(h.runtime);
  assert.equal(h.root.ledger.getTask(first.taskId).status, 'rejected');
  assert.equal(supervisor.busy, true);
  assert.equal(JSON.stringify(latestMessage(supervisor)).includes(secret), false, 'rejection continuation must retain consumed-input projection');
  assert.equal(provisioner.busy, false);
  await assert.rejects(h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'no reviewed execution' } } }), /before.*work/);
  const second = await h.planWork(supervisor, instanceId, [{ objective: 'Read exact evidence first' }]);
  assert.notEqual(first.taskId, second.taskId);
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  assert.equal(h.root.ledger.getTask(first.taskId).status, 'rejected', 'rejected task never silently replayed');
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'reviewed answer' } } });
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'reviewed answer' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('Reviewer cannot approve with blockers or reject without actionable reason', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('review-contract', 'fixed');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Require coherent review', inputs: { question: 'q' } });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Read' }]);
  const reviewer = h.role(instanceId, 'Reviewer');
  await assert.rejects(h.invoke(reviewer, 'submit_review', { verdict: 'approve', blockingIssues: [{ reason: 'Known correctness defect' }] }), /block|review|approval/i);
  assert.equal(reviewer.submitted, false);
  await assert.rejects(h.invoke(reviewer, 'submit_review', { verdict: 'reject' }), /reason|feedback|review/i);
  assert.equal(reviewer.submitted, false);
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve', feedback: 'No blockers', blockingIssues: [] });
  assert.equal(h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent').busy, true);
});

async function finishDirectChild(h, childId, text) {
  const supervisor = h.role(childId, 'Supervisor');
  assert.equal(supervisor.busy, true);
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text } } });
}

async function approveParentOperation(h, parentId) {
  await h.invoke(h.role(parentId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
}

test('nested reviewed teams notify ready, return exact child calls and reuse instance across parent calls', async t => {
  const h = await harness(t, { configure: async module => { module.limits.delegateSupervisor = true; } });
  const childModule = createSupervisedModuleSpec({ id: 'nested-child' });
  childModule.interface = { inputs: { question: { type: 'string', required: true } }, outputs: { answer: { type: 'object', required: true, schema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false } } } };
  childModule.positions.supervisor.consumes = ['question'];
  const childEntry = await h.library.put('modules', childModule);
  const parentId = await h.instantiate('parent', 'scope');
  const parentSupervisor = h.role(parentId, 'Supervisor');
  const parentCall = await h.invoke(h.root.coordinator, 'call_module', { instanceId: parentId, objective: 'Delegate first', inputs: { question: 'one' } });
  const created = await h.invoke(parentSupervisor, 'instantiate_module', { module: exact(childEntry), alias: 'nested' });
  assert.equal(h.root.registry.instance(created.instanceId).status, 'creating');
  assert.equal(h.role(parentId, 'Provisioner').busy, false, 'nested provisioning needs independent review');
  await approveParentOperation(h, parentId);
  await h.invoke(h.role(parentId, 'Provisioner'), 'fulfill_provision');
  assert.equal(parentSupervisor.busy, true);
  assert.equal(latestMessage(parentSupervisor).inputs.instanceReady.instanceId, created.instanceId);
  const nestedCall = await h.invoke(parentSupervisor, 'call_module', { instanceId: created.instanceId, objective: 'First nested', inputs: { question: 'one' } });
  assert.equal(h.role(created.instanceId, 'Supervisor').busy, false, 'child call awaits parent Reviewer');
  await approveParentOperation(h, parentId);
  await finishDirectChild(h, created.instanceId, 'nested-one');
  assert.equal(latestMessage(parentSupervisor).inputs.childCallId, nestedCall.callId);
  await h.invoke(parentSupervisor, 'accept_output', { callId: nestedCall.callId, decision: 'accept' }, { end: false });
  await h.invoke(parentSupervisor, 'submit_report', { outputs: { answer: { text: 'nested-one' } } });
  await h.invoke(h.root.coordinator, 'accept_output', { callId: parentCall.callId, decision: 'accept' });
  const secondParent = await h.invoke(h.root.coordinator, 'call_module', { instanceId: parentId, objective: 'Delegate second', inputs: { question: 'two' } });
  const secondNested = await h.invoke(parentSupervisor, 'call_module', { instanceId: created.instanceId, objective: 'Second nested', inputs: { question: 'two' } });
  await approveParentOperation(h, parentId);
  await finishDirectChild(h, created.instanceId, 'nested-two');
  await h.invoke(parentSupervisor, 'accept_output', { callId: secondNested.callId, decision: 'accept' }, { end: false });
  await h.invoke(parentSupervisor, 'submit_report', { outputs: { answer: { text: 'nested-two' } } });
  assert.notEqual(parentCall.callId, secondParent.callId);
  assert.notEqual(nestedCall.callId, secondNested.callId);
  assert.equal(h.root.registry.callRecord(nestedCall.callId).result.outputs.answer.value.text, 'nested-one');
  assert.equal(h.root.record.moduleInstances.filter(instance => instance.alias === 'nested').length, 1);
  const nestedSessions = h.runtime.instanceSessions(h.root, created.instanceId).map(member => member.id);
  await h.invoke(h.root.coordinator, 'dispose_instance', { instanceId: parentId });
  assert.equal(h.root.registry.instance(created.instanceId).status, 'retired');
  for (const id of nestedSessions) assert.equal(h.adapter.rows.get(id).disposed, true);
});

test('composition tool drives dependency-bound child instances and exact accepted parent outputs', async t => {
  const h = await harness(t, { configure: async (module, library) => {
    module.limits.delegateSupervisor = true;
    const first = createSupervisedModuleSpec({ id: 'composition-first' });
    first.interface = { inputs: { question: { type: 'string', required: true } }, outputs: { answer: { type: 'object', required: true } } };
    first.positions.supervisor.consumes = ['question'];
    const second = createSupervisedModuleSpec({ id: 'composition-second' });
    second.interface = { inputs: { previous: { type: 'object', required: true } }, outputs: { answer: { type: 'object', required: true } } };
    second.positions.supervisor.consumes = ['previous'];
    const one = await library.put('modules', first), two = await library.put('modules', second);
    module.uses = { first: { module: exact(one) }, second: { module: exact(two) } };
    module.wiring = [
      { from: { instance: '$', port: 'question' }, to: { instance: 'first', port: 'question' } },
      { from: { instance: 'first', port: 'answer' }, to: { instance: 'second', port: 'previous' } },
      { from: { instance: 'second', port: 'answer' }, to: { instance: '$', port: 'answer' } },
    ];
  } });
  const parentId = await h.instantiate('composition', 'scope');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId: parentId, objective: 'Compose serially', inputs: { question: 'first-input' } });
  const parent = h.role(parentId, 'Supervisor');
  for (const [alias, output] of [['first', 'first-result'], ['second', 'second-result']]) {
    const step = await h.invoke(parent, 'next_composition_step', {}, { end: false });
    assert.equal(step.action, 'instantiate'); assert.equal(step.alias, alias);
    const created = await h.invoke(parent, 'instantiate_module', { module: step.module, alias, bindings: step.bindings });
    await approveParentOperation(h, parentId); await h.invoke(h.role(parentId, 'Provisioner'), 'fulfill_provision');
    const ready = await h.invoke(parent, 'next_composition_step', {}, { end: false });
    assert.equal(ready.action, 'call'); assert.equal(ready.instanceId, created.instanceId);
    if (alias === 'second') assert.equal(ready.inputs.previous.value.text, 'first-result');
    const child = await h.invoke(parent, 'call_module', { instanceId: ready.instanceId, objective: ready.objective, inputs: ready.inputs });
    await approveParentOperation(h, parentId); await finishDirectChild(h, created.instanceId, output);
    const pending = await h.invoke(parent, 'next_composition_step', {}, { end: false });
    assert.equal(pending.action, 'await'); assert.match(pending.reason, /acceptance/);
    await h.invoke(parent, 'accept_output', { callId: child.callId, decision: 'accept' }, { end: false });
  }
  const final = await h.invoke(parent, 'next_composition_step', {}, { end: false });
  assert.equal(final.action, 'outputs'); assert.equal(final.outputs.answer.value.text, 'second-result');
  await h.invoke(parent, 'submit_report', { outputs: final.outputs });
  assert.equal(h.root.registry.callRecord(call.callId).result.outputs.answer.value.text, 'second-result');
});

test('cancelling active Agent revokes tools immediately and settles only after actual turn end', async t => {
  const h = await harness(t), instanceId = await h.instantiate('cancel', 'scope');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Cancel in-flight', inputs: { question: 'q' } });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Read' }]);
  await h.invoke(h.role(instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  const cancelled = await h.invoke(h.root.coordinator, 'cancel_call', { callId: call.callId, reason: 'User stopped work' });
  assert.equal(cancelled.externalEffectsRolledBack, false);
  assert.equal(h.root.registry.callRecord(call.callId).status, 'cancel-requested');
  assert.equal(worker.row.agent.cancellations.length, 1);
  const exec = { agent: worker.row.agent, signal: new AbortController().signal };
  assert.equal(h.runtime.authorized(h.root, worker, 'read', exec), false);
  const submit = worker.row.options.tools.find(tool => tool.name === 'submit_result');
  await assert.rejects(submit.execute({ outputs: { answer: { text: 'late' } } }, exec), /Unauthorized/);
  await h.runtime.afterTurn(worker, { data: { reason: { kind: 'cancelled' } } }); await drain(h.runtime);
  assert.equal(h.root.registry.callRecord(call.callId).status, 'cancelled');
  assert.equal(h.root.registry.instance(instanceId).status, 'idle');
  assert.equal(h.root.record.paused, false);
  await h.invoke(h.root.coordinator, 'dispose_instance', { instanceId });
});

test('paused call keeps queued review undispatched until owner resumes', async t => {
  const h = await harness(t), instanceId = await h.instantiate('pause', 'scope');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Pause review', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor'), reviewer = h.role(instanceId, 'Reviewer');
  const submit = supervisor.row.options.tools.find(tool => tool.name === 'submit_plan');
  await submit.execute({ operation: 'work', target: { agentId: h.role(instanceId, 'Agent').id }, input: { steps: [{ objective: 'Read after resume' }] } }, { agent: supervisor.row.agent, signal: new AbortController().signal });
  await h.invoke(h.root.coordinator, 'pause_call', { callId: call.callId });
  await h.runtime.afterTurn(supervisor, completed); await drain(h.runtime);
  assert.equal(reviewer.busy, false);
  assert.equal(h.root.record.deliveries.filter(item => item.callId === call.callId && item.state === 'queued').length, 1);
  await h.invoke(h.root.coordinator, 'resume_call', { callId: call.callId });
  assert.equal(reviewer.busy, true);
  assert.equal(h.root.registry.callRecord(call.callId).status, 'running');
});

test('Supervisor cannot create nested teams when module delegation policy denies', async t => {
  const h = await harness(t), instanceId = await h.instantiate('no-delegate', 'scope');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'No child teams', inputs: { question: 'q' } });
  const count = h.root.record.moduleInstances.length;
  await assert.rejects(h.invoke(h.role(instanceId, 'Supervisor'), 'instantiate_module', { module: exact(h.entry), alias: 'forbidden', bindings: { scope: 'child' } }), /does not allow child team delegation/);
  assert.equal(h.root.record.moduleInstances.length, count);
});

test('root Clerk query searches and reads exact native source before returning grounded found report', async t => {
  const h = await harness(t);
  const query = await h.invoke(h.root.coordinator, 'query_clerk', { scope: 'modules', query: 'worker-team', ids: [h.entry.id] });
  const clerk = [...h.runtime.members.values()].find(member => member.role === 'Clerk');
  assert.ok(clerk); assert.equal(clerk.busy, true);
  assert.equal(latestMessage(clerk).purpose, 'query');
  const found = await h.invoke(clerk, 'clerk_search', { query: 'worker-team' }, { end: false });
  assert.equal(found.cards.length, 1); assert.equal(found.coverage.complete, true);
  const page = await h.invoke(clerk, 'clerk_read', { kind: 'modules', reference: exact(h.entry), receiptId: found.receiptId, offset: 0, limit: 8000 }, { end: false });
  assert.equal(page.complete, true);
  const report = await h.invoke(clerk, 'submit_clerk_report', { status: 'found', summary: 'Read exact native module and its interface', sources: [exact(h.entry)] });
  assert.equal(report.status, 'found');
  const notice = h.root.coordinator.row.messages.at(-1);
  assert.equal(notice.purpose, 'clerk-result'); assert.equal(notice.queryId, query.queryId);
  assert.equal(notice.result.sources[0].hash, h.entry.hash);
  assert.equal(h.root.record.queries.find(item => item.id === query.queryId).status, 'completed');
  assert.equal(clerk.busy, false);
});

test('root creates an ad-hoc inline native team without publishing or copying a module asset', async t => {
  const h = await harness(t);
  const emptyWorkspace = await tempWorkspace('module-inline-empty-');
  const emptyLibrary = new AssetLibrary({ workspace: emptyWorkspace });
  h.root.library = emptyLibrary;
  const inline = createSupervisedModuleSpec({ id: 'adhoc-inline-team' });
  const before = await emptyLibrary.list('modules');
  assert.equal(before.entries.length, 0);
  const result = await h.invoke(h.root.coordinator, 'instantiate_module', { module: inline, alias: 'adhoc' });
  await h.invoke(h.runtime.members.get(h.root.record.rootProvisionerId), 'fulfill_provision');
  const instance = h.root.registry.instance(result.instanceId);
  assert.equal(instance.status, 'idle'); assert.equal(instance.moduleRef, null);
  assert.equal(instance.module.id, inline.id);
  const after = await emptyLibrary.list('modules');
  assert.deepEqual(after.entries.map(entry => entry.id), before.entries.map(entry => entry.id));
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId: instance.id, objective: 'Answer directly from temporary team' });
  await h.invoke(h.role(instance.id, 'Supervisor'), 'submit_report', { outputs: {}, summary: 'Temporary team answered' });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('declared Agent seats persist across calls and are reused instead of re-hired', async t => {
  const h = await harness(t, { configure: async module => { module.limits.maxSubordinates = 1; module.limits.maxAgents = 1; } });
  const instanceId = await h.instantiate('seat-one', 'fixed');
  const seats = h.runtime.instanceSessions(h.root, instanceId).filter(member => member.role === 'Agent');
  assert.equal(seats.length, 1);
  const seatId = seats[0].id;
  for (const [question, answer] of [['one', 'a'], ['two', 'b'], ['three', 'c']]) {
    const call = await h.runCall(instanceId, question, answer);
    assert.equal(call.worker.id, seatId, 'the same declared seat carries every work round');
    assert.equal(call.worker.row.disposed, false);
    assert.equal(h.runtime.isRoleSession(seatId), true);
    assert.equal(h.root.record.sessions.some(session => session.id === seatId), true);
    assert.equal(call.worker.busy, false);
    assert.equal(call.worker.callId, null);
    assert.equal(call.worker.lastCallId, call.callId);
    assert.ok(h.root.record.interactions.some(interaction => interaction.header.to.id === seatId), 'interaction audit retained');
  }
  const restored = await h.restore();
  assert.equal(restored.root.record.paused, false);
  const resumed = restored.runtime.instanceSessions(restored.root, instanceId).filter(member => member.role === 'Agent');
  assert.equal(resumed.length, 1, 'idle declared seats are part of the instance identity and resume with it');
  assert.equal(resumed[0].id, seatId);
});

test('partial governance admission retries reuse successful roles and adapter failure leaks no identities', async t => {
  const h = await harness(t);
  const created = await h.invoke(h.root.coordinator, 'instantiate_module', { module: exact(h.entry), alias: 'partial', bindings: { scope: 'fixed' } });
  const provisioner = h.runtime.members.get(h.root.record.rootProvisionerId), originalCreate = h.adapter.createRole;
  const taskId = provisioner.assignment.taskId, deliveryId = provisioner.deliveryId;
  let failedId;
  h.adapter.createRole = async options => { if (options.role === 'Provisioner' && !failedId) { failedId = options.id; throw new Error('Injected role factory failure'); } return originalCreate(options); };
  await assert.rejects(h.invoke(provisioner, 'fulfill_provision'), /Injected role factory failure/);
  await h.runtime.afterTurn(provisioner, completed); await drain(h.runtime);
  assert.equal(h.runtime.isRoleSession(failedId), false); assert.equal(h.runtime.members.has(failedId), false);
  const reviewer = h.role(created.instanceId, 'Reviewer'); assert.ok(reviewer);
  assert.equal(h.root.registry.instance(created.instanceId).status, 'creating');
  assert.equal(h.root.registry.instance(created.instanceId).provisionFailures.length, 1);
  // A failed provisioning round is reported and settled, never left unconfirmed.
  assert.equal(h.root.record.paused, false);
  assert.equal(h.root.record.deliveries.find(delivery => delivery.id === deliveryId).state, 'cancelled');
  assert.equal(h.root.ledger.getTask(taskId).status, 'cancelled');
  assert.equal(h.adapter.messages.some(message => message.value.purpose === 'instance-failed'), true);
  h.adapter.createRole = originalCreate;
  const retried = await h.invoke(h.root.coordinator, 'retry_instantiation', { instanceId: created.instanceId });
  assert.deepEqual(retried, { instanceId: created.instanceId, status: 'creating', retried: true });
  await h.invoke(provisioner, 'fulfill_provision');
  assert.equal(h.role(created.instanceId, 'Reviewer').id, reviewer.id);
  assert.equal(h.runtime.instanceSessions(h.root, created.instanceId).filter(member => member.role === 'Reviewer').length, 1);
  assert.equal(h.root.registry.instance(created.instanceId).status, 'idle');
});

test('result projection failure leaves exact Agent work runnable rather than falsely completed', async t => {
  const h = await harness(t), instanceId = await h.instantiate('result-failure', 'fixed');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Result delivery failure', inputs: { question: 'q' } });
  await h.planWork(h.role(instanceId, 'Supervisor'), instanceId, [{ objective: 'Read' }]);
  await h.invoke(h.role(instanceId, 'Reviewer'), 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  const taskId = worker.assignment.taskId, projection = h.runtime.callProjection;
  h.runtime.callProjection = async () => { throw new Error('Injected input package unavailable'); };
  await assert.rejects(h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'valid' } } }), /package unavailable/);
  assert.equal(h.root.ledger.getTask(taskId).status, 'running'); assert.equal(worker.submitted, false);
  h.runtime.callProjection = projection;
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'valid' } } });
  assert.equal(h.root.ledger.getTask(taskId).status, 'completed');
});

test('ledger result failure never exposes successful module registry result before durable completion', async t => {
  // Final-report verification is disabled here so this test isolates the
  // durable-ledger commit path rather than the post-stage review.
  const h = await harness(t, { configure: async module => { module.limits.reviewMode = 'off'; } }), instanceId = await h.instantiate('report-failure', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Atomic report', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor'), complete = h.root.ledger.complete.bind(h.root.ledger);
  h.root.ledger.complete = async () => { throw new Error('Injected durable ledger failure'); };
  await assert.rejects(h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'valid' } } }), /durable ledger failure/);
  assert.equal(h.root.registry.callRecord(call.callId).status, 'running');
  assert.equal(h.root.registry.instance(instanceId).status, 'busy');
  assert.equal(h.root.registry.callRecord(call.callId).result, undefined);
  h.root.ledger.complete = complete;
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'valid' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('failed restore disposes every partially resumed host row and revokes membership', async t => {
  let failedAdapter;
  const h = await harness(t, { configureRestoreAdapter: host => {
    failedAdapter = host; const resume = host.resumeRole; let count = 0;
    host.resumeRole = async options => { if (++count === 2) throw new Error('Injected resume failure'); return resume(options); };
  } });
  await h.instantiate('restore-failure', 'fixed');
  await assert.rejects(h.restore(), /Injected resume failure/);
  for (const row of failedAdapter.rows.values()) assert.equal(row.disposed, true, 'all admitted rows disposed after failed restore');
});

test('composition rejects wrong child pins and bindings before reserving instances or ledger tasks', async t => {
  let childEntry, otherEntry;
  const h = await harness(t, { configure: async (module, library) => {
    module.limits.delegateSupervisor = true;
    const child = createSupervisedModuleSpec({ id: 'preflight-child' });
    child.interface = { inputs: { scope: { type: 'string', required: true, binding: 'instance' }, question: { type: 'string', required: true } }, outputs: {} };
    const other = { ...child, id: 'preflight-other' };
    childEntry = await library.put('modules', child); otherEntry = await library.put('modules', other);
    module.uses = { child: { module: exact(childEntry) } };
    module.wiring = [
      { from: { instance: '$', port: 'scope' }, to: { instance: 'child', port: 'scope' } },
      { from: { instance: '$', port: 'question' }, to: { instance: 'child', port: 'question' } },
    ];
  } });
  const instanceId = await h.instantiate('preflight-parent', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Exact declared child only', inputs: { question: 'wired-question' } });
  const parent = h.role(instanceId, 'Supervisor');
  await h.invoke(parent, 'next_composition_step', {}, { end: false });
  const snapshot = () => ({ instances: structuredClone(h.root.record.moduleInstances), calls: structuredClone(h.root.record.moduleCalls), tasks: structuredClone(h.root.ledger.listTasks()), deliveries: structuredClone(h.root.record.deliveries) });
  const initial = snapshot();
  await assert.rejects(h.invoke(parent, 'instantiate_module', { module: exact(otherEntry), alias: 'child', bindings: { scope: 'fixed' } }), /does not match declared reference/);
  assert.deepEqual(snapshot(), initial, 'wrong exact package cannot mutate instance/task/call/delivery registries');
  await assert.rejects(h.invoke(parent, 'instantiate_module', { module: exact(childEntry), alias: 'child', bindings: { scope: 'wrong-scope' } }), /does not match declared reference/);
  assert.deepEqual(snapshot(), initial, 'wrong instance binding cannot reserve child alias or ledger task');
  const created = await h.invoke(parent, 'instantiate_module', { module: exact(childEntry), alias: 'child', bindings: { scope: 'fixed' } });
  await approveParentOperation(h, instanceId); await h.invoke(h.role(instanceId, 'Provisioner'), 'fulfill_provision');
  const beforeCall = snapshot();
  await assert.rejects(h.invoke(parent, 'call_module', { instanceId: created.instanceId, objective: 'Wrong data', inputs: { question: 'not-the-wired-question' } }), /do not match selected upstream/);
  assert.deepEqual(snapshot(), beforeCall, 'wrong call values cannot allocate validating call or ledger task');
  assert.equal(h.root.registry.instance(created.instanceId).status, 'idle');
  assert.equal(h.root.registry.callRecord(call.callId).composition.calls.child, undefined);
  const accepted = await h.invoke(parent, 'call_module', { instanceId: created.instanceId, objective: 'Correct data', inputs: { question: 'wired-question' } });
  assert.equal(h.root.registry.callRecord(call.callId).composition.calls.child, accepted.callId);
});


test('a fabricated instance reference is rejected before any instance or task exists', { timeout: 10000 }, async t => {
  const h = await harness(t, { configure: async module => {
    module.interface.inputs.validationSkill = { type: 'skill', required: true, binding: 'instance' };
    module.positions.worker.consumes.push('validationSkill');
    module.positions.supervisor.consumes.push('validationSkill');
  } });
  const instances = h.root.record.moduleInstances.length, tasks = h.root.ledger.listTasks().length;
  await assert.rejects(h.invoke(h.root.coordinator, 'instantiate_module', { module: exact(h.entry), alias: 'bogus',
    bindings: { scope: 'fixed', validationSkill: { id: 'sum-check', revision: 1, hash: '0'.repeat(64) } } }), /sum-check|package|not found|mismatch/i);
  assert.equal(h.root.record.moduleInstances.length, instances, 'no half-created instance');
  assert.equal(h.root.ledger.listTasks().length, tasks, 'no provisioning task');
  assert.equal(h.root.record.paused, false);
  const delivery = h.root.record.deliveries.filter(item => item.assignment?.instanceId);
  assert.equal(delivery.length, 0);
});

test('plan targets an exact idle declared seat across calls', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('pin', 'fixed');
  const seat = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  const first = await h.runCall(instanceId, 'one', 'a');
  assert.equal(first.worker.lastCallId, first.callId);
  const supervisor = h.role(instanceId, 'Supervisor'), reviewer = h.role(instanceId, 'Reviewer');
  const followUp = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Pinned follow-up', inputs: { question: 'q' } });
  await assert.rejects(h.invoke(supervisor, 'submit_plan', { operation: 'work', target: { agentId: 'unknown-seat' }, input: { steps: [{ objective: 'Work' }] } }), /target\.agentId must name a Agent seat/);
  const second = await h.planWork(supervisor, instanceId, [{ objective: 'Work' }]);
  assert.equal(second.workerId, seat.id, 'the plan targets the exact declared seat');
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  assert.equal(seat.busy, true);
  // A busy seat cannot be released with the scaling hire.
  await h.invoke(seat, 'submit_result', { outputs: { answer: { text: 'pinned' } } });
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'pinned' } } });
  assert.equal(seat.busy, false);
  assert.equal(seat.lastCallId, followUp.callId);
});

test('a rejected work result returns the Supervisor to a fresh plan', async t => {
  const h = await harness(t);
  const instanceId = await h.instantiate('reject', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Reject then redo', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor'), reviewer = h.role(instanceId, 'Reviewer');
  await h.planWork(supervisor, instanceId, [{ objective: 'First' }]);
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'first' } } });
  const rejected = await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'reject', reason: 'Need a better answer' }, { end: false });
  assert.equal(rejected.escalationRequired, false);
  assert.equal(rejected.rejections, 1);
  await h.planWork(supervisor, instanceId, [{ objective: 'Second' }]);
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'second' } } });
  await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'accept' }, { end: false });
  await h.invoke(supervisor, 'submit_report', { outputs: { answer: { text: 'second' } } });
  assert.equal(h.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('an exhausted rejection budget escalates to the caller and resumes on approval', async t => {
  const h = await harness(t, { configure: module => { module.limits = { ...module.limits, maxReviewRounds: 1 }; } });
  const instanceId = await h.instantiate('escalate', 'fixed');
  const call = await h.invoke(h.root.coordinator, 'call_module', { instanceId, objective: 'Escalate', inputs: { question: 'q' } });
  const supervisor = h.role(instanceId, 'Supervisor'), reviewer = h.role(instanceId, 'Reviewer');
  await h.planWork(supervisor, instanceId, [{ objective: 'First' }]);
  await h.invoke(reviewer, 'submit_review', { verdict: 'approve' });
  const worker = h.runtime.instanceSessions(h.root, instanceId).find(member => member.role === 'Agent');
  await h.invoke(worker, 'submit_result', { outputs: { answer: { text: 'first' } } });
  const rejected = await h.invoke(supervisor, 'accept_work', { taskId: latestMessage(supervisor).inputs.workId, decision: 'reject', reason: 'Not enough' }, { end: false });
  assert.equal(rejected.escalationRequired, true);
  const request = await h.invoke(supervisor, 'submit_request', { type: 'rejection-budget', reason: 'Need another round', options: ['approve', 'deny'] });
  assert.equal(latestMessage(h.root.coordinator).requestId, request.requestId);
  await h.invoke(h.root.coordinator, 'resolve_request', { requestId: request.requestId, decision: 'approve', note: 'Grant one more round' });
  assert.equal(h.root.registry.callRecord(call.callId).rejections, 0);
  await h.planWork(supervisor, instanceId, [{ objective: 'Second' }]);
  assert.equal(reviewer.busy, true);
});

test('instantiate review exposes safe instance-binding summary without inline values', async t => {
  const h = await harness(t, { configure: async module => { module.limits.delegateSupervisor = true; } });
  const child = createSupervisedModuleSpec({ id: 'binding-summary-child' });
  child.interface.inputs = {
    fixed: { type: 'string', required: true, binding: 'instance' },
    question: { type: 'string', required: true, binding: 'call' },
  };
  child.interface.outputs = { answer: { type: 'string', required: true } };
  child.positions.worker.consumes = ['fixed', 'question'];
  child.positions.supervisor.consumes = ['fixed', 'question'];
  child.positions.worker.outputs = structuredClone(child.interface.outputs);
  child.positions.supervisor.outputs = structuredClone(child.interface.outputs);
  child.positions.worker.produces = ['answer'];
  child.positions.supervisor.produces = ['answer'];
  const childEntry = await h.library.put('modules', child);
  const parentId = await h.instantiate('binding-parent', 'scope');
  await h.invoke(h.root.coordinator, 'call_module', { instanceId: parentId, objective: 'Review child binding', inputs: { question: 'q' } });
  await h.invoke(h.role(parentId, 'Supervisor'), 'instantiate_module', {
    module: exact(childEntry), alias: 'bound-child', bindings: { fixed: 'SECRET_INLINE_VALUE' },
  });
  const reviewer = latestMessage(h.role(parentId, 'Reviewer'));
  assert.deepEqual(reviewer.inputs.instanceBindings.fixed, { kind: 'inline', type: 'string' });
  assert.doesNotMatch(JSON.stringify(reviewer.inputs.instanceBindings), /SECRET_INLINE_VALUE/);
});

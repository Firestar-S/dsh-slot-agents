import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { seedModules } from '../../scripts/seed-modules.mjs';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

export class MemoryAnchor {
  constructor() { this.values = new Map(); }
  async read(id) { return structuredClone(this.values.get(id) ?? null); }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
  async key() { return 'a'.repeat(64); }
}

/** Host boundary stub: role identities and independent message queues only. */
export function mockAdapter() {
  const rows = new Map(), messages = [], disposed = [];
  const make = async (options, existing) => {
    const agent = existing ?? { id: options.id, cancellations: [], cancel(reason) { this.cancellations.push(reason); } };
    const row = { agent, options, messages: [], disposed: false, submissionOnly: false, async dispose() { this.disposed = true; disposed.push(agent.id); } };
    rows.set(agent.id, row); return row;
  };
  return {
    rows, messages, disposed,
    setupExisting: (agent, options) => make(options, agent),
    createRole: options => make(options),
    resumeRole: options => make(options),
    followup(row, text) { const value = JSON.parse(text); row.messages.push(value); messages.push({ id: row.agent.id, value }); },
    setSubmissionOnly(row, enabled) { row.submissionOnly = enabled; row.submissionCalls = (row.submissionCalls ?? 0) + 1; },
    // Tests opt into a routing ceiling scenario by replacing this reader.
    async contextUsage() { return { usedTokens: 1000, contextWindow: 200000, percent: 0 }; },
    async dispose() {},
  };
}

export async function drain(runtime) {
  for (let pass = 0; pass < 200; pass++) {
    const work = [...runtime.operations, ...runtime.queues.values()];
    if (!work.length) return;
    await Promise.all(work);
  }
  throw new Error('Conversation did not drain its managed queues');
}

const completed = { data: { reason: { kind: 'completed' } } };

export function rootModuleSpec() {
  const module = createSupervisedModuleSpec({ id: 'root', tools: { allow: ['read', 'glob', 'grep', 'write', 'edit', 'bash'], deny: [] } });
  module.positions.coordinator = { role: 'Coordinator' };
  module.positions.clerk = { role: 'Clerk' };
  module.entry = 'coordinator';
  return module;
}

/**
 * A scripted conversation against the real native runtime, real immutable
 * packages and real package subprocesses. Roles are driven by explicit tool
 * calls, so the exact arguments a model would send (including wrong ones) are
 * part of the test instead of being assumed correct.
 */
export async function conversation(t, { seed = true, toolRegistry } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'module-conversation-'));
  const anchor = new MemoryAnchor(), adapter = mockAdapter(), library = new AssetLibrary({ workspace });
  if (seed) await seedModules({ destinationLibrary: join(workspace, 'library'), apply: true });
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace, title: 'Slot Agents test' } } };
  const listeners = new Map();
  const on = (name, listener) => {
    const set = listeners.get(name) ?? new Set();
    set.add(listener);
    listeners.set(name, set);
    return () => set.delete(listener);
  };
  // Waterfall dispatch mirroring the Host: a listener may do work and continue
  // with next(); the fallback enters the step.
  const emit = async (name, payload) => {
    const chain = [...(listeners.get(name) ?? [])];
    let index = -1;
    const step = async () => {
      index += 1;
      const listener = chain[index];
      return listener ? listener(payload, step) : { kind: 'enter', messages: [] };
    };
    return step();
  };
  const beforeStep = member => emit('agent/pre-step', { agent: member.row.agent, signal: new AbortController().signal });
  // Session events carry (session, event) and have no waterfall continuation.
  const fire = (name, ...args) => {
    for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
  };
  const ctx = { on, agents: { get: id => id === agent.id ? agent : undefined }, get: () => ({}) };
  const runtime = new ModuleRuntime(ctx, {
    adapter, toolRegistry, library: () => library,
    roots: { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key: 'a'.repeat(64), anchor, module }) },
  });
  // The Host installs the runtime listeners; tests must do the same or lifecycle
  // hooks (pre-step reset, turn/end settlement) never fire.
  runtime.install();
  t.after(async () => {
    try { await drain(runtime); await runtime.dispose(); }
    finally { await rm(workspace, { recursive: true, force: true }); }
  });
  await runtime.initialize(agent, rootModuleSpec());
  await drain(runtime);
  const root = runtime.root('root');

  const roleMember = (role, instanceId) => {
    if (role === 'Coordinator') return root.coordinator;
    if (role === 'Provisioner' && instanceId === undefined) {
      const provisioner = runtime.members.get(root.record.rootProvisionerId);
      if (!provisioner) throw new Error('No live root Provisioner');
      return provisioner;
    }
    const member = runtime.roleMember(root, instanceId, role);
    if (!member) throw new Error(`No live ${role} for instance ${instanceId}`);
    return member;
  };
  const tool = (role, name, instanceId) => {
    const member = roleMember(role, instanceId);
    const entry = member.row.options.tools.find(item => item.name === name);
    if (!entry) throw new Error(`${role} does not expose ${name}`);
    return { member, entry };
  };
  const invoke = async (role, name, args = {}, { instanceId, end = true, toolRef, verify = true } = {}) => {
    const { member, entry } = toolRef ?? tool(role, name, instanceId);
    await beforeStep(member);
    const result = await entry.execute(args, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() {} });
    if (end && member !== root.coordinator) await runtime.afterTurn(member, completed);
    await drain(runtime);
    // The default module policy runs an independent post-stage report review.
    // Conversation tests exercise business flow, so they approve it explicitly
    // here; dedicated verification tests pass { verify: false }.
    if (verify && role === 'Supervisor' && name === 'submit_report' && result?.status === 'verifying') {
      const reviewer = roleMember('Reviewer', instanceId);
      const reviewTool = reviewer.row.options.tools.find(item => item.name === 'submit_review');
      await beforeStep(reviewer);
      await reviewTool.execute({ verdict: 'approve', feedback: 'Post-stage verification approved' },
        { agent: reviewer.row.agent, signal: new AbortController().signal, concludeTurn() {} });
      await runtime.afterTurn(reviewer, completed);
      await drain(runtime);
    }
    return result;
  };
  const reject = async (role, name, args = {}, pattern, options = {}) => {
    await assert.rejects(() => invoke(role, name, args, { ...options, end: false }), pattern);
    await drain(runtime);
  };
  const c = {
    runtime, root, library, workspace, adapter, agent, anchor, emit, fire, beforeStep,
    member: roleMember, tool, invoke, reject, drain,
    async pause() { root.record.paused = true; root.record.pauseReason = 'test pause'; await runtime.save(root); },
    async unpause() { root.record.paused = false; root.record.pauseReason = null; await runtime.save(root); },
    async afterTurn(role, instanceId) { await runtime.afterTurn(roleMember(role, instanceId), completed); await drain(runtime); },
    state: () => ({ paused: root.record.paused, instances: root.record.moduleInstances.length, calls: root.record.moduleCalls.length, tasks: root.ledger.listTasks().length }),
    latestFollowup: () => adapter.messages.at(-1)?.value,
    followups: purpose => adapter.messages.map(item => item.value).filter(value => !purpose || value.purpose === purpose),
  };
  return c;
}

/** Full reviewed call: plan -> approve -> dispatch to the declared seat -> execute. */
export async function runReviewedCall(c, { instanceId, objective, inputs, worker }) {
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective, inputs });
  const workerMember = c.member('Agent', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: workerMember.id }, input: { steps: [{ objective: 'Read the exact target and validate every file' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve', feedback: 'Exact target, read-only tools, agreed output contract' }, { instanceId });
  const outputs = await worker(workerMember, call);
  await c.invoke('Agent', 'submit_result', { outputs, summary: 'Per-file verdicts from the bound skill tool', evidence: [{ kind: 'skill-tool', files: outputs.files.length }] }, { instanceId });
  const workId = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workId;
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  const report = await c.invoke('Supervisor', 'submit_report', { outputs, summary: 'Aggregated verdicts', evidence: [{ kind: 'aggregate', verdict: outputs.verdict }] }, { instanceId });
  return { call, worker: workerMember, report };
}

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AnchorStore } from './store/anchor.js';
import { ModuleStore } from './runtime/module-store.js';
import { ModuleRuntime, MODULE_RUNTIME_VERSION } from './runtime/module-runtime.js';
import { LayeredLibrary } from './module/layered-library.js';
import { createSupervisedModuleSpec, normalizeModuleSpec } from './module/spec.js';
import { installModuleDashboard } from './dashboard/module-server.js';
import { DEFAULT_NATIVE_TOOL_NAMES } from './core/taxonomy.js';
import { waitForAgentToolNames } from './runtime/agent-tools.js';
import Schema from '@deepseek-ai/schemastery';
import { createToolRegistry, HOST_TOOL_EFFECTS } from './core/tool-registry.js';
import { CapabilityPolicies } from './runtime/capability-policies.js';
import { positionGrantDomain, PositionPermissions } from './runtime/position-permissions.js';
import { workspaceScope } from './runtime/workspace-scope.js';

export const Config = Schema.object({
  globalLibrary: Schema.string().default('').description('可选的共享资料库绝对路径。仅供读取；留空不跨工作区检索。'),
  hostTools: Schema.array(Schema.object({
    name: Schema.string().required(), description: Schema.string(),
    effects: Schema.array(Schema.union(HOST_TOOL_EFFECTS.map(effect => Schema.const(effect)))).required(),
  })).default([]).description('显式允许 Agent 岗位使用的宿主工具；请核实全部副作用。'),
  allowUnsafeSessionAutoResume: Schema.boolean().default(false).description('允许在已加载 DSH session-auto-resume 的配置档中运行。角色是普通顶层会话，自动续跑可能绕过 Slot Agents 的不确定结果保护；仅在明确接受风险时开启。'),
});

export const inject = ['commands', 'agents', 'agentPresets', 'storageDomain', 'systemPrompt', 'tools', 'permissionPresets', 'approval', 'sessionData', 'sessionQuery'];
let activeRuntime = null;
export function currentRuntime() { return activeRuntime; }

/** A native root composition, independent of any published module package. */
export function defaultRootModule() {
  const module = createSupervisedModuleSpec({ id: 'root', title: 'Slot Agents', tools: { allow: [...DEFAULT_NATIVE_TOOL_NAMES], deny: [] } });
  module.positions.coordinator = { role: 'Coordinator' };
  module.positions.clerk = { role: 'Clerk' };
  module.entry = 'coordinator';
  return normalizeModuleSpec(module);
}

/** Native module Host lifecycle. Existing legacy roots are never rewritten. */
export async function apply(ctx, config = {}) {
  const optional = name => { try { return ctx.get?.(name); } catch { return undefined; } };
  if (!config.allowUnsafeSessionAutoResume && optional('sessionAutoResume')) {
    throw new Error('Slot Agents 的角色会话不能安全地与 DSH session-auto-resume 同时启用；请关闭该实验 bundle，或在明确接受风险后设置 allowUnsafeSessionAutoResume: true');
  }
  const toolRegistry = createToolRegistry(config.hostTools);
  const anchor = await AnchorStore.open(ctx);
  let grants;
  try { grants = await ctx.storageDomain.open(positionGrantDomain); }
  catch (error) { await anchor.close(); throw error; }
  const scopeOf = agent => workspaceScope(ctx, agent);
  const workspaceOf = agent => scopeOf(agent).cwd;
  const locate = async (rootId, agent) => {
    for (const workspace of scopeOf(agent).locations) {
      if (await ModuleStore.exists({ workspace, rootId })) return workspace;
    }
    return null;
  };
  const roots = {
    async initialize(rootId, agent, module) {
      const scope = scopeOf(agent), key = await anchor.ensureKey(rootId);
      return ModuleStore.initialize({ workspace: scope.directory, rootId, key, anchor, module, cwd: scope.cwd });
    },
    async open(rootId, agent) {
      const workspace = await locate(rootId, agent);
      return workspace ? ModuleStore.discover({ workspace, rootId, anchor }) : null;
    },
    async exists(rootId, agent) {
      return Boolean(await locate(rootId, agent));
    },
    async needsRecovery(rootId, agent) {
      const workspace = await locate(rootId, agent);
      return workspace ? ModuleStore.needsRecovery({ workspace, rootId, anchor }) : false;
    },
  };
  const capabilityPolicies = new CapabilityPolicies();
  const runtime = new ModuleRuntime(ctx, { roots, toolRegistry, capabilityPolicies,
    positionPermissions: new PositionPermissions(ctx, grants.table('grants')),
    library: workspace => new LayeredLibrary({ workspace, globalLibrary: config.globalLibrary }) });
  activeRuntime = runtime;
  // Narrow, mechanism-only extension surface for independently packaged domain
  // policies. The core never parses a namespace's vocabulary or grants it here.
  if (typeof ctx.provide === 'function') ctx.provide('slotAgents', Object.freeze({
    apiVersion: 1,
    capabilities: capabilityPolicies,
  }));
  const starts = new Map(), gates = new WeakSet(), gateDisposers = [], stoppedRoots = new Set();
  const isRoleSession = id => runtime.isRoleSession(id) || runtime.adapter.isRoleSession?.(id) === true;
  let closed = false, recovery = Promise.resolve();
  ctx.effect(() => async () => {
    closed = true;
    for (const dispose of gateDisposers) dispose?.();
    if (watchdog) clearInterval(watchdog);
    await Promise.allSettled([recovery, ...starts.values(), ...(runtime.watchdogRuns?.values() ?? [])]);
    try { await runtime.dispose(); }
    finally { if (activeRuntime === runtime) activeRuntime = null; await Promise.all([anchor.close(), grants.close()]); }
  });
  runtime.install();
  // Advisory supervision tick: pauses stalled running calls and reports context
  // growth. Never cancels work on token estimates. Set SLOT_AGENTS_TICK_MS=0 to
  // disable, e.g. in tests that assert exact scheduling.
  const watchdogMs = Number(process.env.SLOT_AGENTS_TICK_MS ?? 60000);
  const watchdog = watchdogMs >= 1000 ? setInterval(() => {
    runtime.tickAll().catch(error => console.error('[slot-agents module] supervision tick failed', error));
  }, watchdogMs) : null;
  watchdog?.unref?.();

  const presetAgent = agent => agent?.session?.header?.agentPreset === 'slot-agents-worker' ||
    Boolean(agent?.session?.snapshotEvents?.().some(event => event.type === 'agent-preset/selected' && event.data?.agentPreset === 'slot-agents-worker'));
  const started = agent => !agent.session?.snapshotEvents || agent.session.snapshotEvents().some(event => ['turn/start', 'user/message', 'assistant/message', 'tool/result'].includes(event.type));
  const liveAgent = agent => {
    if (!agent || ctx.agents.get(String(agent.id)) !== agent) throw new Error('Exact live root agent is required');
    if (isRoleSession(agent.id)) throw new Error('Role sessions cannot initialize module roots');
    return agent;
  };
  const serializedStart = (agent, fn) => {
    const id = String(agent.id);
    if (starts.has(id)) return starts.get(id);
    const run = Promise.resolve().then(fn).finally(() => { if (starts.get(id) === run) starts.delete(id); });
    starts.set(id, run);
    return run;
  };
  const loadDefinition = async (agent, source) => {
    if (!source) return defaultRootModule();
    if (typeof source === 'object') return normalizeModuleSpec(source);
    const body = JSON.parse(await readFile(resolve(workspaceOf(agent), source), 'utf8'));
    return normalizeModuleSpec(body);
  };
  const initialize = (agent, source, { beforeRequest = false } = {}) => serializedStart(agent, async () => {
    liveAgent(agent);
    if (closed) throw new Error('Module plugin is stopping');
    const id = String(agent.id);
    if (runtime.roots.has(id) || await roots.exists(id, agent)) throw new Error('This session already has runtime records; restore a native root or use a new session. Legacy roots require explicit migration.');
    if ((!beforeRequest && (agent.status !== 'idle' || started(agent)))) throw new Error('Choose Slot Agents in a new empty session before chatting');
    const module = await loadDefinition(agent, source);
    const preset = await ctx.agentPresets.resolve('slot-agents-worker').catch(() => undefined);
    if (preset?.broken) throw new Error(`Slot Agents preset unavailable: ${preset.broken}`);
    if (!presetAgent(agent)) await ctx.agentPresets.select(agent, 'slot-agents-worker');
    if ((await waitForAgentToolNames(agent, ctx.tools)).some(name => ['subagent', 'subagent_fork'].includes(name))) throw new Error('Generic delegation tools remain installed; create a new Slot Agents preset session');
    return runtime.initialize(agent, module);
  });
  const restore = agent => serializedStart(agent, async () => {
    liveAgent(agent);
    const id = String(agent.id);
    if (closed || runtime.roots.has(id)) return;
    if (await roots.exists(id, agent)) return runtime.initialize(agent, null, { restore: true });
    if (presetAgent(agent) && agent.status === 'idle' && !started(agent)) {
      // Inline here rather than recursively waiting on this same start promise.
      const module = defaultRootModule();
      if ((await waitForAgentToolNames(agent, ctx.tools)).some(name => ['subagent', 'subagent_fork'].includes(name))) throw new Error('Generic delegation tools remain; use a new Slot Agents session');
      return runtime.initialize(agent, module);
    }
  });
  const gate = agent => {
    const id = String(agent.id);
    if (isRoleSession(id) || gates.has(agent)) return;
    gates.add(agent);
    // Lazy roots must exist before the first human pre-step after reopening.
    // The request hook runs too late to contribute history to that same step.
    gateDisposers.push(agent.ctx.on('agent/pre-step', async (payload, next) => {
      if (!closed && payload.messages?.some(message => message.source?.kind === 'user')) stoppedRoots.delete(id);
      if (!closed && !isRoleSession(id) && !runtime.roots.has(id) &&
          payload.messages?.some(message => message.source?.kind === 'user') && presetAgent(agent)) await restore(agent);
      return next();
    }));
    gateDisposers.push(agent.ctx.on('agent/request', async (request, next) => {
      if (closed) return next();
      if (!isRoleSession(id)) {
        if (starts.has(id) || !runtime.roots.has(id)) await restore(agent);
        if (!closed && !runtime.roots.has(id) && presetAgent(agent)) {
          await initialize(agent, undefined, { beforeRequest: true });
        }
        // Archived task context is retired inside this open step, before the
        // model request is assembled. Doing it at archive time would write a
        // developer/message outside any turn/step and corrupt the stored log.
        if (runtime.roots.has(id)) {
          try { await runtime.flushArchivedTaskContext(id, request); }
          catch (error) { console.error('[slot-agents module] archived context cleanup before request failed', error); }
        }
      }
      return next();
    }));
  };
  const auto = async agent => {
    if (!agent || isRoleSession(agent.id) || runtime.roots.has(String(agent.id))) return;
    if (stoppedRoots.has(String(agent.id))) return;
    try { await restore(agent); }
    catch (error) { console.error('[slot-agents module] restore/start failed; legacy sessions require a new session:', error); }
  };
  // Background discovery must never hold up plugin installation or role creation.
  // A foreground request bypasses the discovery queue and joins serializedStart.
  const observe = agent => {
    if (closed || gates.has(agent) || isRoleSession(agent.id)) return;
    gate(agent);
    const rootId = String(agent.id);
    const pending = () => !closed && ctx.agents.get(rootId) === agent && !isRoleSession(rootId) && !runtime.roots.has(rootId);
    recovery = recovery.then(async () => {
      if (!pending()) return;
      if (await roots.exists(rootId, agent)) {
        if (!pending() || !await roots.needsRecovery(rootId, agent)) return;
      } else if (!presetAgent(agent) || started(agent)) return;
      if (pending()) await auto(agent);
    }).catch(error => console.error('[slot-agents module] recovery discovery failed:', error));
  };
  // Roles must never inherit the new root-Session Team default. The Team
  // default listener runs on agent/created and only skips when an explicit
  // selection exists; setEnabled(false) itself is a no-op for an unset role.
  // Prepend an explicit false record, then flush it before that listener.
  ctx.on('agent/created', async ({ agent }) => {
    if (!isRoleSession(agent.id)) return;
    const teams = optional('agentTeams');
    if (!teams) return;
    agent.session.append('team/mode', { enabled: false });
    const sessions = optional('sessions');
    if (typeof sessions?.flush === 'function') await sessions.flush(agent.session);
  }, { prepend: true });
  ctx.on('agent/created', ({ agent }) => { observe(agent); });
  ctx.on('agent-preset/selected', (id, preset) => { if (preset === 'slot-agents-worker') void auto(ctx.agents.get(String(id))); });
  ctx.on('session/event', (session, event) => { if (event.type === 'turn/end') void auto(ctx.agents.get(String(session.id))); });
  // DSH 0.4 uses these seams before archiving or permanently deleting a
  // Session. Declare running Slot Agents work and release every owned role
  // Agent handle when DSH asks the Session owners to stop.
  ctx.on('workspace/session-activity', async (request, next) => {
    const items = runtime.sessionActivity(request?.sessionId);
    const activities = (await next?.()) ?? [];
    return items.length ? [...activities, { kind: 'slot-agents', items }] : activities;
  });
  ctx.on('workspace/session-stop', async request => {
    const ids = Array.isArray(request?.sessionIds) ? request.sessionIds.map(String) : [];
    if (!ids.length) return;
    for (const rootId of await runtime.stopSessions(ids, 'DSH session stopped') ?? []) stoppedRoots.add(rootId);
  });
  installModuleDashboard(ctx, runtime, {
    initialize, workspaceOf, slotAgentsPreset: presetAgent,
    async restoreRoot(id) {
      const agent = ctx.agents.get(id);
      if (agent && !isRoleSession(id) && (starts.has(id) || !runtime.roots.has(id))) await restore(agent);
    },
    async listRoots() {
      const rows = [];
      for (const agent of ctx.agents.list()) {
        const rootId = String(agent.id);
        if (isRoleSession(rootId)) continue;
        if (runtime.roots.has(rootId) || await roots.exists(rootId, agent)) {
          rows.push({ rootId, title: agent.session?.header?.title ?? rootId });
        }
      }
      return rows;
    },
  });

  let headless = true;
  try { headless = ctx.get?.('webServer') === undefined; } catch {}
  if (headless) {
    const command = (name, description, fn) => ctx.commands.register({ name, description, handler: async inv => {
      try {
        if (inv.signal?.aborted) throw new Error('Command cancelled');
        liveAgent(inv.agent);
        if (name !== 'module-load') await restore(inv.agent);
        const result = await fn(inv.agent, inv.rawInput?.trim() ?? '');
        return { kind: 'success', text: JSON.stringify(result, null, 2) };
      } catch (error) { return { kind: 'error', text: `slot-agents ${MODULE_RUNTIME_VERSION}: ${error.message}` }; }
    } });
    command('module-load', 'Initialize a native root in a new session; optional ModuleSpec JSON file', (agent, source) => initialize(agent, source));
    command('module-status', 'Inspect native instances, calls and role sessions', agent => runtime.status(String(agent.id)));
    command('module-off', 'Disable this root while retaining immutable task records', agent => runtime.serial(String(agent.id), async () => {
      const root = runtime.root(String(agent.id));
      if (root.agent !== agent || root.coordinator?.row?.agent !== agent) throw new Error('Exact root Coordinator required');
      root.record.enabled = false; root.record.paused = true; root.record.pauseReason = 'Disabled by user';
      await runtime.save(root);
      return runtime.status(root.id);
    }));
  }
  for (const agent of ctx.agents.list()) observe(agent);
}

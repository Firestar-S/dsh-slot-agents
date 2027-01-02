import { randomUUID } from 'node:crypto';
import { ROLE, ALL_ROLES } from '../core/roles.js';
import { defaultToolRegistry, isConfigurableHostToolName } from '../core/tool-registry.js';
import { agentToolNames, agentToolDefinitions } from './agent-tools.js';

const ROLES = new Set(ALL_ROLES);
const FORBIDDEN = new Set(['subagent', 'subagent_fork', 'send_message', 'interrupt_agent']);
// Coordinator interacts only with the user, roles and native module management.
// Even file discovery/reading belongs to subordinate roles, not the root session.
const ROOT_NATIVE_ALLOW = new Set(['ask_user_question']);

// restrict() masks ancestors only. The DSH Agent scope can still receive
// inclusions during agent/created and later. Filter at the root used by both
// ToolStep.capture and dispatch, without replacing the execution-host layer.
function explicitRoot(row, owned) {
  let source;
  const admits = name => owned.has(name) && (!row.submissionOnly || name !== 'material');
  return {
    register() { throw new Error('Explicit root accepts only scoped registrations'); },
    include(registrations) {
      if (source) throw new Error('Explicit root already bound');
      source = registrations;
      return () => { source = undefined; };
    },
    get(name, scope) {
      if (!admits(name)) return undefined;
      const tool = source?.get(name, scope);
      return tool === owned.get(name) ? tool : undefined;
    },
    getAll(scope) {
      return (source?.getAll(scope) ?? []).filter(tool => admits(tool.name) && owned.get(tool.name) === tool);
    },
  };
}

/** A dependency-free equivalent of dsh-llm's createUserMessage(text). */
export function createUserMessage(text) {
  if (typeof text !== 'string') throw new TypeError('followup text must be a string');
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
}

function definitions(options) {
  const input = options.tools ?? options.onTool ?? [];
  const result = Array.isArray(input) ? input : Object.entries(input).map(([name, definition]) => ({ ...definition, name }));
  const seen = new Set();
  for (const definition of result) {
    if (!definition || typeof definition.name !== 'string' || !definition.name ||
        typeof definition.description !== 'string' || !definition.parameters ||
        typeof definition.execute !== 'function' || !definition.output?.schema ||
        typeof definition.output.render !== 'function') {
      throw new TypeError('role tools require name, description, parameters, execute, and output.schema/render');
    }
    if (seen.has(definition.name) || FORBIDDEN.has(definition.name)) {
      throw new Error(`invalid or duplicate role tool: ${definition.name}`);
    }
    seen.add(definition.name);
  }
  return result;
}

/**
 * Durable role sessions, not a model driver or an authorization authority.
 *
 * Public API:
 *   createRole(options) / resumeRole(options) -> { id, agent, handle, dispose }
 *   setupExisting(agent, options) -> the same row, without an owned handle
 *   setAssignment(rowOrAgent, assignment), followup(rowOrAgent, text), dispose()
 *
 * Options: id, rootAgent, templateId, role (A..E), prompt (string or function),
 * nativeTools (D only), tools (explicit ToolDefinitions; onTool is an alias),
 * assignment (value or live getter), canExecute(name, exec, assignment),
 * agentOptions, presetId (optional explicit mount), setup(agentCtx, agent).
 * Without presetId, composeFrom inherits the root's exact preset revision.
 * The host must select a role-safe root preset: public tools.restrict cannot
 * remove registrations installed on the agent's own scope by other plugins.
 */
export class HostAdapter {
  constructor(ctx, { createUserMessage: messageFactory = createUserMessage, onError, lifecycleOwnedByRuntime = false, toolRegistry = defaultToolRegistry } = {}) {
    this.ctx = ctx;
    this.toolRegistry = toolRegistry;
    this.messageFactory = messageFactory;
    this.onError = onError;
    this.rows = new Map();
    this.closed = false;
    this.pending = new Set();
    // Standalone adapters own their plugin cleanup. A ModuleRuntime instead
    // releases this adapter after its own work drains; Cordis runs sibling
    // effects concurrently, so a second owner could dispose role rows too early.
    this.ownerDisposer = lifecycleOwnedByRuntime ? undefined : ctx.effect(() => () => this.dispose());
  }

  // The unscoped native root is only a discovery hint. Restriction and actual
  // availability are checked afresh on each Agent, never inferred from this list.
  discoverHostTools() {
    if (this.closed) throw new Error('HostAdapter is disposed');
    return agentToolDefinitions(undefined, this.ctx.tools)
      .filter(({ name }) => this.toolRegistry.has(name) || isConfigurableHostToolName(name))
      .map(({ name, description }) => ({ name, description: typeof description === 'string' ? description.slice(0, 1000) : '' }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  _row(options) {
    if (this.closed) throw new Error('HostAdapter is disposed');
    if (!options || !ROLES.has(options.role)) throw new Error(`role must be one of ${ALL_ROLES.join(', ')}`);
    if (typeof options.id !== 'string' || !options.id) throw new Error('role session id is required');
    const existing = this.rows.get(options.id);
    if (existing) throw new Error(`role session already bound: ${options.id}`);
    if (typeof options.prompt !== 'string' && typeof options.prompt !== 'function') {
      throw new TypeError('a complete role prompt is required');
    }
    const native = options.nativeTools ?? [];
    if (!Array.isArray(native) || native.some((name) => typeof name !== 'string' || !name || FORBIDDEN.has(name))) {
      throw new Error('nativeTools must be an explicit list without generic delegation tools');
    }
    if (options.role !== ROLE.Agent && native.some(name => name !== 'ask_user_question')) throw new Error('only the Agent role may inherit native tools; Coordinator may use ask_user_question');
    if (options.role === ROLE.Agent) {
      for (const name of native) if (!this.toolRegistry.has(name)) throw new Error(`unknown global tool or missing grant: ${name}`);
    }
    if (options.canExecute !== undefined && typeof options.canExecute !== 'function') {
      throw new TypeError('canExecute must be a synchronous host authorization callback');
    }
    const tools = definitions(options);
    const nativeNames = new Set(native);
    if (nativeNames.size !== native.length || tools.some((tool) => nativeNames.has(tool.name))) {
      throw new Error('native and role tool names must be unique and disjoint');
    }
    const row = {
      id: options.id, role: options.role, templateId: options.templateId,
      agent: undefined, handle: undefined, assignment: options.assignment,
      options, tools, nativeNames, pinned: new Map(), expected: new Set([...native, ...tools.map((tool) => tool.name)]),
      effects: [], ready: false, disposed: false, error: undefined,
      dispose: () => this._disposeRow(row),
    };
    this.rows.set(row.id, row);
    return row;
  }

  /** Includes creation-in-flight: Host announces agent/created before its factory
   * returns, so runtime membership alone is not yet authoritative at that edge. */
  isRoleSession(id) {
    const row = this.rows.get(String(id));
    return Boolean(row?.owned);
  }

  _resolve(subject) {
    const row = typeof subject === 'string' ? this.rows.get(subject)
      : this.rows.get(subject?.id ?? subject?.agent?.id);
    if (!row || (typeof subject === 'object' && subject !== row && subject !== row.agent)) {
      throw new Error('agent is not bound to this adapter');
    }
    return row;
  }

  _assignment(row) {
    return typeof row.assignment === 'function' ? row.assignment() : row.assignment;
  }

  /**
   * Resolve the effective filesystem sandbox mode, not the presentation preset.
   * Since DSH 0.3.0-rc.4 a session's named preset can derive to the reserved
   * display-only "custom" after a role-only approval-policy pin (for example
   * approval:never on an Agent). `permissionPresets.resolve('custom')` throws
   * even when the effective sandbox is perfectly valid. The sandbox policy
   * service owns that effective mode and is the authoritative seam here.
   */
  _sandboxMode(session) {
    const policy = this.ctx.get?.('sandboxPolicy') ?? this.ctx.sandboxPolicy;
    if (policy && typeof policy.resolve === 'function') {
      const resolved = policy.resolve({ session });
      if (typeof resolved?.mode !== 'string') throw new Error('sandboxPolicy.resolve returned no sandbox mode');
      return resolved.mode;
    }
    const permissions = this.ctx.permissionPresets;
    const preset = permissions.current(session);
    if (preset === 'custom') throw new Error('permission preset "custom" has no configured sandbox bundle and sandboxPolicy is unavailable');
    const bundle = permissions.resolve(preset);
    if (typeof bundle?.sandbox !== 'string') throw new Error(`permission preset "${preset}" returned no sandbox mode`);
    return bundle.sandbox;
  }

  _denial(row, exec) {
    if (this.closed || row.disposed || !row.ready || row.error || row.switchingTools) {
      const reason = row.error?.message ? `: ${String(row.error.message).slice(0, 300)}` : '';
      return `Role agent is not ready or has been quarantined${reason}`;
    }
    if (exec.agent !== row.agent) return 'Role tool requires the exact bound agent';
    // Root Coordinator may ask the user, but never reads files or executes work.
    if (row.nativeRoot && ROOT_NATIVE_ALLOW.has(exec.name)) return undefined;
    if (row.rootDenied?.has(exec.name)) return 'Coordinator cannot read, discover or modify files or execute host work; delegate file work to subordinate roles through a module call, and library lookup to query_clerk';
    if (!row.expected.has(exec.name) || FORBIDDEN.has(exec.name)) return `Tool is not allowed for role ${row.role}`;
    if (row.submissionOnly && row.nativeNames.has(exec.name)) return 'Business tools are disabled during result submission';
    try {
      const assignment = this._assignment(row);
      const native = row.nativeNames.has(exec.name) && row.role === ROLE.Agent;
      const permission = row.options.positionPermission;
      if (permission && !['inspect_assignment', 'submit_request', 'submit_result'].includes(exec.name)) {
        permission.require();
        if (row.permissionBlocked || permission.mode(row.agent.session) !== permission.preset || this.ctx.approval.overrideOf(row.agent.session) !== 'never')
          return '岗位权限已变化，请重新确认授权或重建岗位';
      }
      const grant = native ? this.toolRegistry.get(exec.name) : undefined;
      if (native && !grant) return 'Host tool grant is missing or revoked';
      if (grant?.source === 'host') {
        // A provider may disappear, be replaced, or be masked after a batch
        // was accepted. Pin its original definition through Host wrappers.
        const current = (this.ctx.tools ?? row.actx.tools).get(exec.name, row.agent);
        const pin = row.pinned.get(exec.name);
        if (!current || !pin || (current.origin ?? current) !== pin ||
            (exec.definition && (exec.definition.origin ?? exec.definition) !== pin)) return 'Host tool is unavailable or its definition changed';
      }
      // External services can write outside the shell executor. Keep the
      // built-in filesystem/shell policy in DSH; check both live bundles for
      // generation and all non-read-only configurable tools.
      if (grant && (grant.effects.includes('generate') || (grant.source === 'host' && !grant.readOnly))) {
        for (const session of [row.options.rootAgent.session, row.agent.session]) {
          const sandbox = this._sandboxMode(session);
          if (!['workspace-write', 'danger-full-access'].includes(sandbox)) return `${exec.name} requires writable root and Agent sessions`;
        }
      }
      const coordinatorQuestion = row.role === ROLE.Coordinator && exec.name === 'ask_user_question';
      if (row.nativeNames.has(exec.name) && !coordinatorQuestion &&
          (row.role !== ROLE.Agent || assignment?.approved !== true || assignment?.status !== 'executing')) {
        return 'Native tools require an approved, executing D assignment';
      }
      // No implicit approval from ambient initiator, tool arguments, or durable lineage.
      if (row.options.canExecute) {
        const allowed = row.options.canExecute(exec.name, exec, assignment);
        // A string is a human/model readable reason; it tells the Coordinator why the
        // action was refused instead of the opaque generic sentence.
        if (allowed !== true) return typeof allowed === 'string' && allowed.trim() ? allowed : 'Host runtime denied this role action';
      }
    } catch (error) {
      // Keep the fail-closed result, but never discard the cause: the previous
      // constant string made a provider race indistinguishable from a policy
      // denial and left callers guessing which layer to repair.
      const detail = error instanceof Error ? error.message : String(error);
      return `Host runtime authorization failed: ${detail.slice(0, 500) || 'unknown guard error'}`;
    }
    return undefined;
  }

  _assertSchemas(row) {
    const entries = agentToolDefinitions(row.agent, this.ctx.tools);
    const names = entries.map(tool => tool.name);
    const actual = new Set(names);
    // A narrowed Agent shows only the native tools the signed task granted, plus its
    // own role tools. `row.expected` stays the full ceiling for the guard, so hiding a
    // tool is presentation, never authority.
    const visibleNative = row.nativeAllowed === undefined ? row.nativeNames : new Set(row.nativeAllowed);
    const expected = row.submissionOnly
      ? new Set(row.tools.map(tool => tool.name).filter(name => !row.options.explicitContext || name !== 'material'))
      : new Set([...visibleNative, ...row.tools.map(tool => tool.name)]);
    const extra = names.filter((name) => !expected.has(name));
    const missing = [...expected].filter((name) => !actual.has(name));
    // Even a denied tool's schema can carry business data. Do not echo it.
    if (row.options.explicitContext && extra.length) throw new Error('Explicit context cannot admit foreign tool schemas');
    if (row.options.explicitContext && entries.some(entry => (entry.origin ?? entry) !== row.ownedDefinitions.get(entry.name))) {
      throw new Error('Explicit context tool identity mismatch');
    }
    // Our own tools must be present and unique in every case. A foreign tool
    // installed asynchronously on this exact agent scope (for example a Host
    // feature that auto-attaches after creation) cannot be removed by restrict,
    // but the guard denies it. Tolerate that harmless presentation drift for
    // every role; only generic delegation tools are a privilege-boundary failure
    // that must quarantine the row. Core role tools and registered native/package
    // tools remain exactly as reviewed.
    const dangerous = extra.filter(name => FORBIDDEN.has(name));
    const fatal = missing.length || names.length !== actual.size || dangerous.length > 0;
    if (fatal) {
      throw new Error(`role ${row.role} schema mismatch; extra: ${(dangerous.length ? dangerous : extra).join(', ') || '(none)'}; missing: ${missing.join(', ') || '(none)'}. Own-scope tools cannot be hidden by restrict; use a role-safe preset.`);
    }
    for (const entry of entries) {
      if (!row.nativeNames.has(entry.name) || this.toolRegistry.get(entry.name)?.source !== 'host') continue;
      const definition = entry.origin ?? entry;
      if (row.pinned.has(entry.name) && row.pinned.get(entry.name) !== definition) throw new Error(`Host tool definition changed: ${entry.name}`);
      row.pinned.set(entry.name, definition);
    }
    const foreign = row.nativeRoot ? extra.filter(name => !ROOT_NATIVE_ALLOW.has(name)) : extra;
    row.foreignTools = foreign.length ? foreign : undefined;
    return names;
  }

  _quarantine(row, error) {
    row.ready = false;
    row.error = error instanceof Error ? error : new Error(String(error));
    try { row.agent?.cancel?.({ kind: 'hook', reason: row.error.message }); } catch { /* retain denial */ }
    try { this.onError?.(row.error, row); } catch { /* diagnostics cannot lift the guard */ }
  }

  _applyPosition(row) {
    const permission = row.options.positionPermission;
    const session = row.agent.session;
    if (row.role !== ROLE.Agent || row.options.contextSnapshot || row.options.explicitContext)
      throw new Error('Position permissions require a declared Agent seat without copied or explicit context');
    permission.require();
    if (permission.preset === 'read-only') {
      // Not every DSH deployment has a named read-only preset. Only narrow
      // via the standard delegation event; never synthesize a writable mode.
      session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' });
    } else this.ctx.permissionPresets.set(session, permission.preset);
  }

  _pinPosition(row) {
    const permission = row.options.positionPermission;
    this.ctx.approval.setPolicy(row.agent, 'never');
    if (this.ctx.approval.overrideOf(row.agent.session) !== 'never' ||
        permission.mode(row.agent.session) !== (row.permissionBlocked ? 'read-only' : permission.preset))
      throw new Error('Cannot verify position sandbox or approval policy');
  }

  _blockPosition(row) {
    row.permissionBlocked = true;
    row.agent.session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' });
  }

  /**
   * DSH derives `custom` from a named permission preset when an approval
   * override (not the sandbox) differs. Roles use approval=never, so recover
   * the root's effective named sandbox mode only when an explicit approval
   * override explains `custom`/`auto`. Never guess from an arbitrary custom
   * bundle that has no such override.
   */
  _rootPreset(rootAgent) {
    const permissions = this.ctx.permissionPresets;
    const current = permissions?.current?.(rootAgent.session);
    if (current && !['custom', 'auto'].includes(current)) return current;
    const events = rootAgent.session.snapshotEvents?.() ?? [];
    const modes = ['read-only', 'workspace-write', 'danger-full-access'];
    const recorded = [...events].reverse().find(event => event.type === 'permission/preset')?.data?.preset;
    const observedSandbox = [...events].reverse().find(event => event.type === 'sandbox/mode')?.data?.mode;
    if (modes.includes(recorded) && (!observedSandbox || observedSandbox === recorded)) return recorded;
    const approval = this.ctx.approval?.overrideOf?.(rootAgent.session);
    if (approval === undefined) return current;
    const resolved = this.ctx.get?.('sandboxPolicy')?.resolve?.({ session: rootAgent.session })?.mode;
    const sandbox = resolved ?? observedSandbox;
    return modes.includes(sandbox) ? sandbox : current;
  }

  // One grant may be in use by several instances and live roots. The guard
  // also rechecks the table, including across a concurrent create/resume.
  refreshPosition(key) {
    for (const row of this.rows.values()) {
      if (!row.ready || row.disposed || row.options.positionPermission?.key !== key) continue;
      try {
        try { this._applyPosition(row); row.permissionBlocked = false; }
        catch { this._blockPosition(row); }
        this._pinPosition(row);
      } catch (error) { this._quarantine(row, error); }
    }
  }

  _copyPermissions(row, rootAgent) {
    if (row.options.positionPermission) {
      try { this._applyPosition(row); }
      catch (error) {
        // A revoked grant must not lock its owner out of the entire root on
        // restart. Restore the seat disabled, never with its old full access.
        if (!row.resuming || error.code !== 'UNAUTHORIZED') throw error;
        this._blockPosition(row);
      }
      return;
    }
    const copiedPreset = row.options.contextSnapshot?.permissionPreset;
    if (row.options.contextSnapshot) {
      const permissions = this.ctx.permissionPresets;
      if (typeof copiedPreset !== 'string' || !copiedPreset || ['custom', 'auto'].includes(copiedPreset) || !permissions?.current || !rootAgent?.session) throw new Error('Copied role permission preset is unavailable or unsafe');
      if (this._rootPreset(rootAgent) !== copiedPreset) throw new Error('Source role permission preset differs from the current root; refusing to widen or change copied permissions');
      const bundle = row.options.contextSnapshot.permissionBundle;
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(bundle?.sandbox)) throw new Error('Copied role sandbox cannot be verified');
      if (bundle.sandbox) {
        const events = rootAgent.session.snapshotEvents?.();
        if (!events) throw new Error('Current root permission knobs cannot be verified for copied role');
        const sandbox = [...events].reverse().find(event => event.type === 'sandbox/mode')?.data?.mode;
        if (bundle.sandbox && bundle.sandbox !== sandbox) throw new Error('Source permission sandbox differs from current root; copying is refused');
        // Role sessions intentionally use approval=never within the inherited
        // sandbox; a root's ask policy must not be mistaken for sandbox widening.
      }
      permissions.set(row.agent.session, copiedPreset);
    }
    if (!row.nativeNames.size && !row.options.explicitContext) return;
    const permissions = this.ctx.permissionPresets;
    if (!permissions || !rootAgent?.session || !row.agent.session) {
      throw new Error('native tool inheritance requires root session permissionPresets');
    }
    const preset = this._rootPreset(rootAgent);
    // No fabricated default, auto selection, or escalation for an unmatched bundle.
    if (preset === 'custom' || preset === 'auto') {
      throw new Error(`cannot safely inherit ${preset} permission preset; select a concrete preset first`);
    }
    permissions.set(row.agent.session, preset);
  }

  async _setup(row, actx, agent, existing = false) {
    if (this.closed || row.disposed) throw new Error('HostAdapter was disposed during role setup');
    if (String(agent.id) !== row.id || agent.ctx !== actx) throw new Error('role setup agent identity mismatch');
    row.agent = agent;
    row.nativeRoot = existing;
    row.actx = actx;
    // Guard first; setup and creation listeners may add capabilities later.
    row.guardDisposer = actx.tools.guard((exec) => this._denial(row, exec));
    if (!existing) {
      if (!row.options.rootAgent?.ctx) throw new Error('rootAgent is required for child setup');
      if (row.options.presetId !== undefined) await this.ctx.agentPresets.mount(actx, row.options.presetId);
      else this.ctx.agentPresets.composeFrom(actx, row.options.rootAgent.ctx);
      this._copyPermissions(row, row.options.rootAgent);
    }
    // Keep EMPTY allow: []: omitting it would expose all inherited tools. The root
    // retains only user questions; file work belongs to subordinate roles.
    const available = new Set(agentToolNames(agent, this.ctx.tools));
    const rootNative = row.nativeRoot ? [...ROOT_NATIVE_ALLOW].filter(name => available.has(name)) : [];
    row.effects.push(actx.tools.restrict({ allow: [...row.nativeNames, ...rootNative] }));
    if (row.options.explicitContext) {
      // A complete prompt replaces sections, not the Host's dynamic user context.
      // Required context (including Host constraints) must remain in force.
      if (typeof actx.systemPrompt.suppressRuntimeContext !== 'function') throw new Error('Host cannot suppress optional runtime context');
      row.effects.push(actx.systemPrompt.suppressRuntimeContext());
      if (existing || row.role !== ROLE.Agent || row.nativeNames.size || typeof actx.tools.setRoot !== 'function') {
        throw new Error('Explicit context requires an independent Agent tool root');
      }
      row.ownedDefinitions = new Map();
      row.effects.push(actx.tools.setRoot(explicitRoot(row, row.ownedDefinitions)));
    }
    row.effects.push(actx.systemPrompt.section({
      name: 'slot-agents-role', order: 100, complete: true, interpolate: false,
      text: row.options.prompt,
    }));
    for (const definition of row.tools) {
      const scoped = {
        ...definition,
        execute: async (args, exec) => {
          if (exec?.name !== definition.name) throw new Error('Role tool execution name mismatch');
          const reason = this._denial(row, exec);
          if (reason) throw new Error(reason);
          return definition.execute(args, exec);
        },
      };
      row.ownedDefinitions?.set(scoped.name, scoped);
      row.effects.push(actx.tools.register(scoped));
    }
    const commit = await row.options.setup?.(actx, agent);
    this._assertSchemas(row);
    if (row.nativeRoot) row.rootDenied = new Set([...available].filter(name => !ROOT_NATIVE_ALLOW.has(name)));
    row.effects.push(actx.on('tools/change', () => {
      if (!row.ready || row.disposed || row.switchingTools) return;
      try { this._assertSchemas(row); } catch (error) { this._quarantine(row, error); }
    }));
    return commit;
  }

  /** Capture full canonical role history, never a summary or folded surface.
   * readSession supports both live and archived sources and balances interrupted
   * persisted tails. Only closed, stable observations are admitted here: this
   * makes the SDK fork seed equal to the exact prefix plus its inherited marker.
   */
  /**
   * Current context pressure for one role session. Displays only aggregate
   * projections; never reads or copies the role log.
   */
  async contextUsage(sourceId) {
    if (typeof sourceId !== 'string' || !sourceId.trim()) return null;
    let query;
    try { query = this.ctx.get?.('sessionQuery'); } catch { /* optional service lookup */ }
    query ??= this.ctx.sessionQuery;
    if (!query?.observeSession) return null;
    try {
      const observation = await query.observeSession(sourceId, { projectionMode: 'all' });
      const projections = observation?.projections?.values;
      const pressure = projections?.contextPressure;
      const usedTokens = pressure?.projectedTokens ?? pressure?.pressureTokens;
      const contextWindow = pressure?.contextWindow;
      if (!Number.isFinite(usedTokens) || !Number.isFinite(contextWindow) || contextWindow <= 0) return null;
      return {
        usedTokens,
        contextWindow,
        percent: Math.min(100, Math.max(0, Math.round((usedTokens / contextWindow) * 100))),
      };
    } catch {
      return null;
    }
  }
  /** Cumulative provider-reported token usage for one role session. Unlike
   * contextUsage this is a cost/work budget, not the next request's occupancy. */
  async tokenUsage(sourceId) {
    if (typeof sourceId !== 'string' || !sourceId.trim()) return null;
    let query;
    try { query = this.ctx.get?.('sessionQuery'); } catch { /* optional service lookup */ }
    query ??= this.ctx.sessionQuery;
    if (!query?.observeSession) return null;
    try {
      const observation = await query.observeSession(sourceId, { projectionMode: 'all' });
      const usage = observation?.projections?.values?.tokenUsage;
      if (!usage || !Number.isFinite(usage.uncachedInputTokens) || !Number.isFinite(usage.outputTokens)) return null;
      return {
        uncachedInputTokens: usage.uncachedInputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens ?? 0,
        cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      };
    } catch {
      return null;
    }
  }

  /**
   * Stage a visible-surface replacement for a stateless role. The Session id,
   * actor identity and audit log stay intact; only the messages visible to the
   * next model request are retired. The replacement is committed separately on
   * the next step/start: developer/message is a step event, and appending it
   * during pre-step (before step/start) leaves the persisted log invalid.
   */
  async resetRoleContext(subject) {
    const row = this._resolve(subject);
    row.pendingContextReset = undefined;
    const session = row.agent?.session;
    if (!session?.append) return { status: 'unsupported', reason: 'Session append is unavailable' };
    let query;
    try { query = this.ctx.get?.('sessionQuery'); } catch { /* optional service lookup */ }
    query ??= this.ctx.sessionQuery;
    if (!query?.readSurface) return { status: 'unsupported', reason: 'Session surface query is unavailable' };
    const surface = await query.readSurface(String(session.id));
    const nodes = surface?.events;
    if (!Array.isArray(nodes)) return { status: 'failed', reason: 'Invalid session surface' };
    const messageTypes = new Set(['user/message', 'assistant/message', 'tool/result', 'developer/message']);
    const visible = nodes.filter(node => messageTypes.has(node.type) && node.data?.message?.source?.kind !== 'slot-agents-context-reset').map(node => node.seq);
    if (!visible.length) return { status: 'already_clean' };
    const position = new Map(nodes.map((node, index) => [node.seq, index]));
    const runs = [];
    for (const seq of visible) {
      const index = position.get(seq);
      const run = runs.at(-1);
      if (run && run.index + run.seqs.length === index) run.seqs.push(seq);
      else runs.push({ index, seqs: [seq] });
    }
    row.pendingContextReset = runs.map(run => {
      const startSeq = run.seqs[0], endSeq = run.seqs.at(-1);
      // surfaceOp.replace shadows every surface node in the range, not only the
      // message nodes: interleaved tool/call, step and system nodes must be named in
      // sourceEventSeqs or the persisted log fails replay as corrupt.
      const shadowed = nodes.filter(node => node.seq >= startSeq && node.seq <= endSeq).map(node => node.seq);
      return { startSeq, endSeq, sourceEventSeqs: [...new Set([startSeq, endSeq, ...shadowed])].sort((a, b) => a - b) };
    });
    return { status: 'reset_done', prepared: row.pendingContextReset.length };
  }

  /**
   * Commit a staged replacement inside the Host's open step. Callers must
   * invoke this synchronously on step/start so the developer/message carries
   * that step's turn/step and precedes the next assignment's user messages.
   */
  commitRoleContextReset(subject, position) {
    const row = this._resolve(subject);
    const plan = row.pendingContextReset;
    row.pendingContextReset = undefined;
    if (!plan) return { status: 'already_clean' };
    const turn = position?.turn, step = position?.step;
    if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step) || turn < 1 || step < 1) {
      return { status: 'failed', reason: 'An open Host step is required to commit a Reviewer context reset' };
    }
    const session = row.agent?.session;
    if (!session?.append) return { status: 'unsupported', reason: 'Session append is unavailable' };
    for (const run of plan) {
      session.append('developer/message', {
        turn, step,
        message: { id: randomUUID(), role: 'developer', source: { kind: 'slot-agents-context-reset' }, content: [] },
      }, { surfaceOp: { op: 'replace', startSeq: run.startSeq, endSeq: run.endSeq }, sourceEventSeqs: run.sourceEventSeqs });
    }
    return { status: 'reset_done' };
  }

  async captureRoleContext(sourceId) {
    if (typeof sourceId !== 'string' || !sourceId.trim()) throw new Error('Source role session id is required');
    const source = this.rows.get(sourceId);
    const sourceSeq = source?.agent?.session?.seq;
    if (source?.agent?.status === 'running') throw new Error('Source role session is running; wait for its turn to finish before copying');
    let query;
    try { query = this.ctx.get?.('sessionQuery'); } catch { /* optional service lookup */ }
    query ??= this.ctx.sessionQuery;
    if (!query?.readSession) throw new Error('Full role history requires sessionQuery.readSession; copying without history is refused');
    const observation = await query.readSession(sourceId);
    if (source?.agent?.status === 'running' || (sourceSeq !== undefined && source.agent.session.seq !== sourceSeq)) throw new Error('Source role session changed while copying; wait for a stable turn');
    if (observation?.session?.id !== sourceId || !Array.isArray(observation.events)) throw new Error('Invalid canonical role history observation');
    const seed = structuredClone(observation.events);
    let turn = false, step = false;
    for (const [index, event] of seed.entries()) {
      if (event.seq !== index || typeof event.type !== 'string' || !Number.isFinite(event.time)) throw new Error('Role history must be a contiguous canonical log');
      if (event.type === 'turn/start') turn = true;
      if (event.type === 'turn/end') turn = false;
      if (event.type === 'step/start') step = true;
      if (event.type === 'step/end') step = false;
    }
    if (turn || step) throw new Error('Source role history has an open turn or step; stop or recover it before copying');
    let permissionPreset;
    if (source?.agent?.session && this.ctx.permissionPresets?.current) permissionPreset = this.ctx.permissionPresets.current(source.agent.session);
    if (!permissionPreset || permissionPreset === 'custom') permissionPreset = [...seed].reverse().find(event => event.type === 'permission/preset')?.data?.preset;
    if (typeof permissionPreset !== 'string' || !permissionPreset || ['custom', 'auto'].includes(permissionPreset)) throw new Error('Source role permission preset is unavailable or unsafe; exact context copying is refused');
    const permissionBundle = {
      sandbox: [...seed].reverse().find(event => event.type === 'sandbox/mode')?.data?.mode ?? null,
      approval: [...seed].reverse().find(event => event.type === 'approval/policy')?.data?.policy ?? null,
    };
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(permissionBundle.sandbox)) throw new Error('Source role sandbox cannot be verified; copying is refused');
    const inheritedEventCount = seed.length;
    if (seed.length) seed.push({ type: 'session/end-seed', seq: seed.length, time: seed.at(-1).time, data: { inherited: true } });
    return { version: 1, sourceSessionId: sourceId, permissionPreset, permissionBundle, inheritedEventCount, seed };
  }

  _contextSeed(snapshot) {
    if (!snapshot || snapshot.version !== 1 || typeof snapshot.sourceSessionId !== 'string' || !Array.isArray(snapshot.seed) ||
        !Number.isSafeInteger(snapshot.inheritedEventCount) || snapshot.inheritedEventCount < 0) throw new Error('Invalid role context snapshot');
    const seed = structuredClone(snapshot.seed), count = snapshot.inheritedEventCount;
    if (seed.length !== count + (count ? 1 : 0) || seed.some((event, index) => event.seq !== index)) throw new Error('Invalid role context snapshot prefix');
    if (count && (seed[count].type !== 'session/end-seed' || seed[count].data?.inherited !== true)) throw new Error('Role context snapshot must preserve its inherited marker');
    return { seed, inheritedEventCount: count };
  }

  async _start(options, resume) {
    const independent = options.explicitContext || options.requireFreshSession;
    if (independent && options.contextSnapshot) throw new Error('Independent session cannot seed role history');
    const row = this._row(options);
    row.owned = true;
    row.resuming = resume;
    let factorySettled;
    row.factoryPending = new Promise(resolve => { factorySettled = resolve; });
    const operation = (async () => {
      try {
        // Roles are ordinary top-level Sessions. The root is used only for
        // preset/permission composition; no parentAgent/parentSession/origin/
        // subagent depth is attached.
        const route = options.rootAgent?.model?.current?.() ?? options.rootAgent?.options;
        const explicit = options.agentOptions ?? {};
        const inherited = !explicit.provider && !explicit.model && route?.provider && route?.model
          ? { provider: route.provider, model: route.model, ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) } : {};
        const shared = {
          ...((Object.keys(inherited).length || options.agentOptions !== undefined) ? { agentOptions: { ...inherited, ...explicit } } : {}),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
          setup: (actx, agent) => this._setup(row, actx, agent),
        };
        if (resume && options.contextSnapshot) throw new Error('Context seeding requires a fresh role session, not resume');
        const context = options.contextSnapshot ? this._contextSeed(options.contextSnapshot) : null;
        const meta = {
          ...(options.rootAgent?.session?.header?.cwd === undefined ? {} : { cwd: options.rootAgent.session.header.cwd }),
          isSeeded: Boolean(context),
          ...(options.presetId === undefined ? {} : { agentPreset: options.presetId }),
        };
        if (resume) {
          row.handle = await this.ctx.agents.resume({ ...shared, resumeSessionId: row.id });
        } else if (context) {
          // DSH 0.4 no longer accepts seed/inheritedEventCount on agents.create.
          // Prepare the canonical Session data first, then transfer ownership
          // to the Agent factory through createFromData.
          if (typeof this.ctx.sessionData?.create !== 'function' ||
              typeof this.ctx.agents.createFromData !== 'function') {
            throw new Error('Host cannot seed role history: sessionData.create and agents.createFromData are required');
          }
          const data = await this.ctx.sessionData.create(row.id, meta, {
            seed: context.seed,
            inheritedEventCount: context.inheritedEventCount,
            ...(options.signal === undefined ? {} : { signal: options.signal }),
          });
          row.handle = await this.ctx.agents.createFromData(data, shared);
        } else {
          row.handle = await this.ctx.agents.create({ ...shared, sessionId: row.id, meta });
        }
        factorySettled();
        if (row.disposed) {
          // Cleanup waits for factory ownership before draining the late handle;
          // the denial guard must remain installed throughout that drain.
          throw new Error('role creation was disposed before its handle returned');
        }
        if (this.closed || row.handle.agent !== row.agent) {
          throw new Error('role creation was disposed or returned a different agent');
        }
        // agent/created listeners are serial and run AFTER setup, before create resolves.
        this._assertSchemas(row);
        if (independent) {
          const session = row.agent.session;
          if (session?.id !== row.id || session.header?.isSeeded || session.header?.parentSession || session.inheritedEventCount !== 0) {
            throw new Error('Cannot verify independent session');
          }
          if (!resume) {
            const events = session.snapshotEvents?.();
            if (!Array.isArray(events) || events.some(e => e.surfaceOp || ['turn/start', 'user/message', 'developer/message', 'assistant/message', 'tool/result', 'system/message'].includes(e.type))) {
              throw new Error('Cannot verify empty initial history for independent session');
            }
          }
        }
        // A role child has no answerer for an approval prompt, so an inherited `ask`
        // policy would fail closed mid-task. The sandbox mode still bounds every write,
        // which is the same tradeoff the in-process delegation path makes.
        if (options.positionPermission) {
          if (!row.permissionBlocked) {
            options.positionPermission.require();
            // Fresh DSH sessions may pin the user's default in agent/created
            // when the initial set() was a no-op against deployment defaults.
            if (options.positionPermission.mode(row.agent.session) !== options.positionPermission.preset) this._applyPosition(row);
          }
          this._pinPosition(row);
        } else if (!resume && this.ctx.approval) {
          try { this.ctx.approval.setPolicy(row.agent, 'never'); }
          catch { /* keep the inherited policy; the sandbox still applies */ }
        }
        row.ready = true;
        return row;
      } catch (error) {
        factorySettled();
        this._quarantine(row, error);
        await this._disposeRow(row);
        throw error;
      }
    })();
    this.pending.add(operation);
    try { return await operation; } finally { this.pending.delete(operation); }
  }

  createRole(options) { return this._start(options, false); }
  async resumeRole(options) {
    // Never adopt an agent created outside our guarded setup. The registry may
    // be empty while a previous writer drains, or during factory publication.
    const message = `session "${options.id}" is already owned by an active write handle`;
    for (const delay of [0, 150, 500, 1200]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      options.signal?.throwIfAborted?.();
      if (this.closed) throw new Error('HostAdapter is disposed');
      if (this.ctx.agents.get?.(options.id)) continue;
      try { return await this._start(options, true); }
      catch (error) {
        if (error.message !== message || this.rows.has(options.id)) throw error;
      }
    }
    throw Object.assign(new Error(message), { code: 'ROLE_WRITER_BUSY', sessionId: options.id });
  }

  async setupExisting(agent, options) {
    const row = this._row({ ...options, id: String(agent.id), rootAgent: agent });
    try {
      const commit = await this._setup(row, agent.ctx, agent, true);
      commit?.commit();
      this._assertSchemas(row);
      row.ready = true;
      return row;
    } catch (error) {
      // A native root's agent is not ours to dispose, but our *row* is. Leaving a
      // quarantined row bound denies every tool forever and `_row` refuses to
      // rebind it, so one failed setup would brick the session with no recovery.
      // Disposing the row lifts our guard/restriction and restores the session's
      // native surface; the caller still sees the failure and must treat the root
      // as uninitialised.
      this._quarantine(row, error);
      await this._disposeRow(row);
      throw error;
    }
  }

  setAssignment(subject, assignment) {
    const row = this._resolve(subject);
    if (row.disposed) throw new Error('role agent is disposed');
    row.assignment = assignment;
  }

  /** Hide inherited business tools as well as deny execution during a submission-only turn. */
  /**
   * Narrow the host-visible native tools of an Agent to the signed task's
   * `executionTools`. The restriction layers on top of the role restriction, so
   * role tools stay visible; `_denial` still uses the full ceiling, and the runtime
   * capability guard remains the authority. Idempotent per allowed set.
   */
  setNativeTools(subject, names) {
    const row = this._resolve(subject);
    if (row.role !== ROLE.Agent) throw new Error('native tool narrowing requires an Agent');
    if (!Array.isArray(names) || names.some(name => typeof name !== 'string' || !name)) throw new Error('native tools must be an array of names');
    const allowed = [...new Set(names)];
    for (const name of allowed) {
      if (!row.nativeNames.has(name)) throw new Error(`native tool '${name}' is not granted to this Agent`);
      if (FORBIDDEN.has(name)) throw new Error(`native tool '${name}' is forbidden`);
    }
    const key = [...allowed].sort().join('\u0000');
    if (!row.ready || row.error || row.disposed || row.switchingTools) throw new Error('role agent is not ready');
    if (row.nativeKey === key) return;
    const previous = { restriction: row.nativeRestriction, allowed: row.nativeAllowed, key: row.nativeKey };
    let next, lifted = false;
    // Restrictions intersect. During read -> bash the intermediate intersection is
    // empty, not the final schema. Defer observers but deny every execution until
    // the final assertion; install-before-remove never exposes the full ceiling.
    row.switchingTools = true;
    try {
      next = row.agent.ctx.tools.restrict({ allow: allowed });
      previous.restriction?.(); lifted = true;
      row.nativeRestriction = next; row.nativeAllowed = allowed; row.nativeKey = key;
      this._assertSchemas(row);
    } catch (error) {
      try {
        // Restore the old restriction before releasing the failed replacement.
        const restored = lifted && previous.restriction
          ? row.agent.ctx.tools.restrict({ allow: previous.allowed ?? [...row.nativeNames] })
          : previous.restriction;
        next?.();
        row.nativeRestriction = restored; row.nativeAllowed = previous.allowed; row.nativeKey = previous.key;
        this._assertSchemas(row);
      } catch (rollbackError) {
        this._quarantine(row, new AggregateError([error, rollbackError], 'Native tool switch rollback failed'));
      }
      throw error;
    } finally { row.switchingTools = false; }
  }
  setSubmissionOnly(subject, enabled) {
    const row = this._resolve(subject);
    // Any role may be locked down for a one-shot handoff retry: hide business
    // tools and keep only the typed submission. The runtime's `authorized` gate
    // is authoritative; this only hides tools from the model.
    if (typeof enabled !== 'boolean') throw new Error('Submission mode requires a boolean flag');
    if (!row.ready || row.disposed || row.error) throw new Error('role agent is not ready');
    if (Boolean(row.submissionOnly) === enabled) return;
    row.switchingTools = true;
    row.submissionOnly = enabled;
    try {
      if (enabled) row.submissionRestriction = row.agent.ctx.tools.restrict({ allow: [] });
      else { const dispose = row.submissionRestriction; row.submissionRestriction = null; dispose?.(); }
      this._assertSchemas(row);
    } catch (error) { this._quarantine(row, error); throw error; }
    finally { row.switchingTools = false; }
  }

  followup(subject, text, { source } = {}) {
    const row = this._resolve(subject);
    if (!row.ready || row.disposed || row.error) throw new Error('role agent is not ready');
    try { this._assertSchemas(row); } catch (error) {
      this._quarantine(row, error);
      throw error;
    }
    if (typeof text !== 'string') throw new TypeError('followup text must be a string');
    if (source?.kind === 'agent-message' && (source.form !== 'relay' || typeof source.senderSessionId !== 'string' || !source.senderSessionId.trim())) throw new TypeError('Agent relay requires an exact sender session');
    // Same native provenance and framing as DSH subagents.sendMessage. `user`
    // is the Host message container, not a claim that a human sent the report.
    const content = source?.kind === 'agent-message' ? `Agent ${source.senderSessionId} sent a message:\n${text}` : source?.kind === 'slot-agents' ? `Slot Agents system notice:\n${text}` : text;
    const base = this.messageFactory(content);
    const message = source === undefined ? base : { ...base, source };
    if (!message || typeof message.id !== 'string' || message.role !== 'user' ||
        !['user', 'agent-message', 'slot-agents'].includes(message.source?.kind) || !Array.isArray(message.content) ||
        message.content.length !== 1 || message.content[0]?.type !== 'text' ||
        message.content[0]?.text !== content) throw new Error('message factory must return a valid text user message');
    // A root may be initialized before its first model selection. Resolve the
    // route again at delivery, and repair only a missing child selection; never
    // overwrite a role's own persisted choice when resuming an existing session.
    if (row.owned && row.agent.model?.current && !row.agent.model.current()) {
      const route = row.options.rootAgent?.model?.current?.() ?? row.options.rootAgent?.options;
      if (!route?.provider || !route?.model || typeof row.agent.model.select !== 'function') throw new Error('Role model unavailable: select a provider/model on the root before delivering work');
      row.agent.model.select({ provider: route.provider, model: route.model, ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) });
    }
    row.agent.followup(message);
    return message;
  }

  async _disposeRow(row) {
    if (row.disposal) return row.disposal;
    row.ready = false;
    row.disposed = true;
    row.disposal = (async () => {
      // Creation may still be inside Host's agent/created dispatch and not have
      // returned a handle. Never lift authority boundaries before ownership is
      // known and the agent has drained.
      await row.factoryPending;
      // If drain fails, keep it quarantined rather than exposing native tools.
      await row.handle?.dispose();
      row.submissionRestriction?.(); row.submissionRestriction = null;
      row.nativeRestriction?.(); row.nativeRestriction = null;
      for (const dispose of row.effects.splice(0).reverse()) await dispose();
      await row.guardDisposer?.();
      if (this.rows.get(row.id) === row) this.rows.delete(row.id);
    })();
    return row.disposal;
  }

  async dispose() {
    if (this.disposal) return this.disposal;
    this.closed = true;
    this.disposal = (async () => {
      // Factory ownership also tears down setup-in-flight; no polling or model calls.
      await Promise.allSettled([...this.pending]);
      const outcomes = await Promise.allSettled([...this.rows.values()].map((row) => this._disposeRow(row)));
      const failures = outcomes.filter((result) => result.status === 'rejected').map((result) => result.reason);
      if (failures.length) throw new AggregateError(failures, 'role session cleanup failed');
    })();
    return this.disposal;
  }
}

export default HostAdapter;

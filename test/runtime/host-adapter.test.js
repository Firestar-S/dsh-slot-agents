import test from 'node:test';
import assert from 'node:assert/strict';
import { HostAdapter, createUserMessage } from '../../src/runtime/host-adapter.js';

const schema = { type: 'object', properties: {}, additionalProperties: false };
function tool(name, execute = async () => ({ ok: true })) {
  return {
    name, description: `Perform ${name}.`, parameters: schema, execute,
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
  };
}

/** Models real registry layers: inherited masks intersect; own-scope tools bypass
 * those masks. Guard denial does NOT change presentation. create announces AFTER
 * setup/commit; no factory-side model invocation is needed to test admission. */
function harness({ created, setupCreated, permission = 'workspace-write' } = {}) {
  const events = new Map();
  const globals = new Map([['read', tool('read')], ['bash', tool('bash')], ['subagent', tool('subagent')]]);
  const effects = [];
  const contexts = new Map();
  const calls = { create: [], resume: [], compose: [], mount: [], permission: [], restrict: [], reports: [], disposed: [], data: [], fromData: [] };
  const emit = (name, payload) => {
    for (const listener of [...(events.get(name) ?? [])]) listener(payload);
  };
  const listen = (name, listener) => {
    if (!events.has(name)) events.set(name, new Set());
    events.get(name).add(listener);
    return () => events.get(name).delete(listener);
  };
  const effect = (install) => {
    const cleanup = install();
    let active = true;
    const dispose = async () => {
      if (!active) return;
      active = false;
      await cleanup?.();
    };
    effects.push(dispose);
    return dispose;
  };
  const registrations = (agent) => {
    const state = contexts.get(agent);
    if (!state) return globals;
    const inherited = new Map(globals);
    for (const restriction of state.restrictions) {
      for (const name of inherited.keys()) {
        if (restriction.allow && !restriction.allow.includes(name)) inherited.delete(name);
      }
    }
    return new Map([...inherited, ...state.own]);
  };
  const visible = agent => {
    const root = contexts.get(agent)?.root;
    return root ? new Map(root.getAll(agent).map(t => [t.name, t])) : registrations(agent);
  };
  const makeAgent = (id, preset = 'safe') => {
    const state = { own: new Map(), guards: new Set(), restrictions: new Set(), sections: new Map(), preset };
    const agent = {
      id, session: { id, header: { cwd: '/work', agentPreset: preset }, permission,
        append(type, data) { assert.equal(type, 'sandbox/mode'); this.permission = data.mode; } },
      messages: [], canceled: [],
      followup(message) { this.messages.push(message); },
      cancel(cause) { this.canceled.push(cause); },
    };
    contexts.set(agent, state);
    agent.ctx = {
      state, effect, on: listen,
      systemPrompt: { section(section) {
        assert.equal(state.sections.has(section.name), false);
        state.sections.set(section.name, section);
        return () => state.sections.delete(section.name);
      } },
      tools: {
        // DSH 0.3 exposes registry entries through getAll(); keep schemas() here
        // only as a test-side projection used by older assertions.
        getAll(scope) { return [...visible(scope).values()]; },
        schemas(scope) {
          return [...visible(scope).values()].map(({ name, description, parameters }) => ({ name, description, parameters }));
        },
        get(name, scope) { return state.root ? state.root.get(name, scope) : visible(scope).get(name); },
        setRoot(root) {
          assert.equal(state.root, undefined);
          root.include({ get: (name, scope) => registrations(scope).get(name), getAll: scope => [...registrations(scope).values()] });
          state.root = root;
          emit('tools/change');
          return () => { delete state.root; };
        },
        restrict(filter) {
          assert.notDeepEqual(filter, {});
          assert.ok(Array.isArray(filter.allow));
          for (const name of filter.allow) {
            if (!globals.has(name) || state.own.has(name)) throw new Error(`unknown global tool "${name}"`);
          }
          calls.restrict.push(filter);
          state.restrictions.add(filter);
          emit('tools/change');
          return () => { state.restrictions.delete(filter); emit('tools/change'); };
        },
        register(definition) {
          if (state.own.has(definition.name)) throw new Error('duplicate scoped tool');
          state.own.set(definition.name, definition);
          emit('tools/change');
          return () => { state.own.delete(definition.name); emit('tools/change'); };
        },
        guard(guard) { state.guards.add(guard); return () => state.guards.delete(guard); },
        async execute(exec) {
          // Guard execution is independent of model-facing schemas.
          const scope = contexts.get(exec.agent);
          for (const guard of scope?.guards ?? []) {
            const reason = guard(exec);
            if (reason) throw new Error(reason);
          }
          const definition = visible(exec.agent).get(exec.name);
          if (!definition) throw new Error('UNKNOWN_TOOL');
          return definition.execute(exec.arguments, exec);
        },
      },
    };
    return agent;
  };
  const rootAgent = makeAgent('root');
  const run = async (options, resume, data) => {
    const id = options.sessionId ?? options.resumeSessionId;
    const agent = makeAgent(id, 'unbound');
    const meta = data?.meta ?? options.meta;
    if (meta) {
      agent.session.header = { ...agent.session.header, ...meta, isSeeded: Boolean(meta.isSeeded) };
      agent.session.inheritedEventCount = data?.inheritedEventCount ?? 0;
      if (data) agent.session.seed = data.seed;
    }
    const handle = {
      agent, async dispose() {
        calls.disposed.push(id);
        assert.equal([...agent.ctx.state.guards].some((guard) => guard({ agent, name: 'read' })), true,
          'denial remains installed while owned agent drains');
      },
    };
    try {
      const commit = await options.setup(agent.ctx, agent);
      commit?.commit();
      await setupCreated?.(agent, options, resume);
      await created?.(agent);
      return handle;
    } catch (error) {
      calls.disposed.push(id);
      throw error;
    }
  };
  const ctx = {
    effect, on: listen,
    agents: {
      create(options) { calls.create.push(options); return run(options, false); },
      resume(options) { calls.resume.push(options); return run(options, true); },
      createFromData(data, options) { calls.fromData.push({ data, options }); return run({ ...options, sessionId: data.id }, false, data); },
    },
    sessionData: {
      async create(id, meta, options = {}) {
        const data = { id, meta, seed: options.seed ?? [], inheritedEventCount: options.inheritedEventCount ?? 0, closed: false };
        calls.data.push(data);
        return data;
      },
    },
    agentPresets: {
      composeFrom(child, parent) { calls.compose.push([child, parent]); child.state.preset = parent.state.preset; return parent.state.preset; },
      async mount(child, id) { calls.mount.push([child, id]); child.state.preset = id; return { id }; },
    },
    permissionPresets: {
      current(session) { return session.permission; },
      set(session, name) { calls.permission.push([session.id, name]); session.permission = name; },
    },
  };
  return { ctx, rootAgent, calls, globals, makeAgent, effects, emit };
}
const opts = (h, role = 'Supervisor', extra = {}) => ({
  id: `agent-${role}`, rootAgent: h.rootAgent, role, templateId: `template-${role}`,
  prompt: `Complete prompt for ${role}.`, nativeTools: [], tools: [tool(`submit_${role}`)], ...extra,
});
const execute = (row, name, extra = {}) => row.agent.ctx.tools.execute({
  agent: row.agent, name, arguments: {}, signal: new AbortController().signal, ...extra,
});

test('explicit context excludes foreign schemas and optional runtime context; rejects history', async () => {
  let events = [], active = 0;
  const h = harness({ created(agent) {
    agent.session.inheritedEventCount = 0;
    agent.session.snapshotEvents = () => events;
  } });
  const adapter = new HostAdapter(h.ctx);
  const strict = id => opts(h, 'Agent', { id, explicitContext: true, tools: [tool('submit_result'), tool('material')] });
  const fresh = id => opts(h, 'Agent', { id, requireFreshSession: true });
  await adapter.createRole(fresh('ordinary'));
  events = [{ type: 'assistant/message' }];
  await assert.rejects(adapter.createRole(fresh('not-fresh')), /empty initial history/);
  await assert.rejects(adapter.createRole({ ...strict('snapshot'), contextSnapshot: {} }), /cannot seed/);
  await assert.rejects(adapter.createRole(strict('unsupported')), /cannot suppress/);
  h.ctx.agentPresets.composeFrom = child => {
    child.systemPrompt.suppressRuntimeContext = () => { active++; return () => { active--; }; };
    child.tools.register(tool('preset_external'));
  };
  events = [{ type: 'user/message' }];
  await assert.rejects(adapter.createRole(strict('history')), /empty initial history/);
  events = [];
  const row = await adapter.createRole(strict('clean'));
  assert.equal(active, 1);
  const { tools, state } = row.agent.ctx;
  const remove = tools.register(tool('SECRET'));
  assert.equal(row.ready, true);
  assert.deepEqual(tools.getAll(row.agent).map(t => t.name), ['submit_result', 'material']);
  assert.equal(tools.get('SECRET', row.agent), undefined);
  await assert.rejects(execute(row, 'SECRET'));
  remove();
  adapter.setSubmissionOnly(row, true);
  assert.deepEqual(tools.getAll(row.agent).map(t => t.name), ['submit_result']);
  assert.equal(tools.get('material', row.agent), undefined);
  adapter.setSubmissionOnly(row, false);
  assert.equal(tools.get('material', row.agent), state.own.get('material'));
  state.own.set('material', tool('material'));
  h.emit('tools/change');
  assert.equal(tools.get('material', row.agent), undefined);
  assert.equal(row.ready, false);
  assert.match(row.error.message, /schema mismatch/);
  const leaked = await adapter.createRole(strict('bad-host'));
  leaked.agent.ctx.tools.getAll = () => [tool('SECRET')];
  h.emit('tools/change');
  assert.equal(leaked.ready, false);
  assert.match(leaked.error.message, /foreign tool schemas/);
  assert.doesNotMatch(leaked.error.message, /SECRET/);
  await adapter.dispose();
  assert.equal(active, 0);
});

test('roles inherit the live root model route but explicit options win', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const route = { provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' };
  h.rootAgent.options = { provider: 'stale', model: 'old' };
  h.rootAgent.model = { current: () => route };
  await adapter.createRole(opts(h));
  assert.deepEqual(h.calls.create[0].agentOptions, route);
  await adapter.createRole(opts(h, 'Clerk', { agentOptions: { provider: 'explicit', model: 'chosen' } }));
  assert.deepEqual(h.calls.create[1].agentOptions, { provider: 'explicit', model: 'chosen' });
  await adapter.dispose();
});

test('delivery repairs a missing role model selected after initial creation, not an existing role route', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h));
  let selected;
  row.agent.model = { current: () => selected, select: value => { selected = value; } };
  h.rootAgent.model = { current: () => ({ provider: 'root-provider', model: 'root-model' }) };
  adapter.followup(row, 'first');
  assert.deepEqual(selected, { provider: 'root-provider', model: 'root-model' });
  h.rootAgent.model.current = () => ({ provider: 'different', model: 'later' });
  adapter.followup(row, 'second');
  assert.deepEqual(selected, { provider: 'root-provider', model: 'root-model' });
  await adapter.dispose();
});

test('role context snapshots capture exact canonical history and seed only a fresh independent session', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const events = [
    { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 2, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'full old context' }] } }, surfaceOp: { op: 'append' } },
    { seq: 2, time: 3, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  const queried = [];
  h.ctx.sessionQuery = { async readSession(id) { queried.push(id); return { session: { id }, events }; } };
  events.push({ seq: 3, time: 4, type: 'permission/preset', data: { preset: 'workspace-write' } });
  events.push({ seq: 4, time: 5, type: 'sandbox/mode', data: { mode: 'workspace-write' } });
  h.rootAgent.session.snapshotEvents = () => events;
  const snapshot = await adapter.captureRoleContext('archived-source');
  assert.deepEqual(queried, ['archived-source']);
  assert.deepEqual(snapshot.seed.slice(0, 5), events);
  assert.equal(snapshot.inheritedEventCount, 5);
  assert.equal(snapshot.permissionPreset, 'workspace-write');
  assert.deepEqual(snapshot.seed[5], { seq: 5, time: 5, type: 'session/end-seed', data: { inherited: true } });
  events[1].data.message.content[0].text = 'changed after observation';
  assert.equal(snapshot.seed[1].data.message.content[0].text, 'full old context');
  const row = await adapter.createRole(opts(h, 'Agent', { contextSnapshot: snapshot }));
  const data = h.calls.data[0], transfer = h.calls.fromData[0];
  assert.equal(data.meta.isSeeded, true);
  assert.equal(data.inheritedEventCount, 5);
  assert.deepEqual(data.seed, snapshot.seed);
  assert.equal(data.meta.parentSession, undefined);
  assert.equal(data.meta.origin, undefined);
  assert.equal(transfer.data, data);
  assert.equal(transfer.options.seed, undefined);
  assert.equal(transfer.options.meta, undefined);
  assert.equal(row.agent.messages.length, 0, 'seeding does not followup or execute history');
  snapshot.seed[1].data.message.content[0].text = 'snapshot changed';
  assert.equal(data.seed[1].data.message.content[0].text, 'full old context');
  await adapter.dispose();
});

test('role context snapshot capture refuses missing, malformed, open and live-running history', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  await assert.rejects(adapter.captureRoleContext('missing'), /readSession/);
  h.ctx.sessionQuery = { async readSession(id) { return { session: { id }, events: [{ seq: 2, time: 1, type: 'user/message' }] }; } };
  await assert.rejects(adapter.captureRoleContext('bad'), /contiguous/);
  h.ctx.sessionQuery.readSession = async id => ({ session: { id }, events: [{ seq: 0, time: 1, type: 'turn/start' }] });
  await assert.rejects(adapter.captureRoleContext('open'), /open turn/);
  const row = await adapter.createRole(opts(h));
  row.agent.status = 'running';
  await assert.rejects(adapter.captureRoleContext(row.id), /running/);
  row.agent.status = 'idle';
  h.ctx.sessionQuery.readSession = async id => { row.agent.status = 'running'; return { session: { id }, events: [] }; };
  await assert.rejects(adapter.captureRoleContext(row.id), /changed/);
  await adapter.dispose();
});

test('role context seed rejects invalid snapshots and resume seeding, but permits an empty canonical session', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  h.ctx.sessionQuery = { async readSession(id) { return { session: { id }, events: [] }; } };
  const empty = await adapter.createRole(opts(h, 'Supervisor', { id: 'empty' }));
  await assert.rejects(adapter.captureRoleContext(empty.id), /sandbox cannot be verified/);
  const snapshot = { version: 1, sourceSessionId: empty.id, seed: [], inheritedEventCount: 0, permissionPreset: 'workspace-write', permissionBundle: { sandbox: 'workspace-write', approval: 'never' } };
  h.rootAgent.session.snapshotEvents = () => [{ type: 'sandbox/mode', data: { mode: 'workspace-write' } }];
  assert.deepEqual(snapshot.seed, []);
  const row = await adapter.createRole(opts(h, 'Reviewer', { contextSnapshot: snapshot }));
  assert.equal(h.calls.data.at(-1).inheritedEventCount, 0);
  assert.equal(h.calls.data.at(-1).meta.isSeeded, true);
  assert.equal(h.calls.fromData.at(-1).data, h.calls.data.at(-1));
  assert.equal(row.agent.messages.length, 0);
  await assert.rejects(adapter.createRole(opts(h, 'Agent', { contextSnapshot: { ...snapshot, inheritedEventCount: 1 } })), /prefix/);
  await assert.rejects(adapter.resumeRole(opts(h, 'Provisioner', { contextSnapshot: snapshot })), /fresh role/);
  await adapter.dispose();
});

test('copied roles retain source sandbox and reject permission preset or sandbox widening', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const events = [
    { seq: 0, time: 1, type: 'permission/preset', data: { preset: 'workspace-write' } },
    { seq: 1, time: 2, type: 'sandbox/mode', data: { mode: 'workspace-write' } },
    { seq: 2, time: 3, type: 'approval/policy', data: { policy: 'never' } },
  ];
  h.ctx.sessionQuery = { async readSession(id) { return { session: { id }, events }; } };
  h.rootAgent.session.snapshotEvents = () => [events[1], { ...events[2], data: { policy: 'ask' } }];
  const snapshot = await adapter.captureRoleContext('old');
  await adapter.createRole(opts(h, 'Reviewer', { contextSnapshot: snapshot }));
  assert.equal(h.calls.permission.at(-1)[1], 'workspace-write');
  h.rootAgent.session.permission = 'danger-full-access';
  await assert.rejects(adapter.createRole(opts(h, 'Agent', { contextSnapshot: snapshot })), /differs/);
  h.rootAgent.session.permission = 'workspace-write';
  h.rootAgent.session.snapshotEvents = () => [{ ...events[1], data: { mode: 'danger-full-access' } }];
  await assert.rejects(adapter.createRole(opts(h, 'Provisioner', { contextSnapshot: snapshot })), /sandbox differs/);
  h.ctx.sessionQuery.readSession = async id => ({ session: { id }, events: [] });
  await assert.rejects(adapter.captureRoleContext('unknown-permissions'), /permission preset/);
  await adapter.dispose();
});

test('role inheritance recovers a recorded named preset when approval makes the root appear custom', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  h.rootAgent.session.permission = 'custom';
  h.rootAgent.session.snapshotEvents = () => [
    { type: 'permission/preset', data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', data: { mode: 'workspace-write' } },
  ];
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['read'] }));
  assert.equal(h.calls.permission.at(-1)[1], 'workspace-write');
  assert.equal(row.agent.session.permission, 'workspace-write');
  await adapter.dispose();
});

test('role inheritance falls back to the effective sandbox only when an approval override explains custom', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  h.rootAgent.session.permission = 'custom';
  h.rootAgent.session.snapshotEvents = () => [{ type: 'sandbox/mode', data: { mode: 'workspace-write' } }];
  h.ctx.approval = { overrideOf: () => 'never' };
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['read'] }));
  assert.equal(row.agent.session.permission, 'workspace-write');
  await adapter.dispose();
});

test('role inheritance never upgrades an arbitrary custom root to a writable preset', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  h.rootAgent.session.permission = 'custom';
  h.rootAgent.session.snapshotEvents = () => [{ type: 'sandbox/mode', data: { mode: 'workspace-write' } }];
  await assert.rejects(adapter.createRole(opts(h, 'Agent', { nativeTools: ['read'] })), /cannot safely inherit custom/);
  await adapter.dispose();
});

test('role relays use native agent-message framing with exact sender identity', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h));
  const message = adapter.followup(row, '{"purpose":"report"}', { source: { kind: 'agent-message', form: 'relay', senderSessionId: 'session-sender' } });
  assert.deepEqual(message.source, { kind: 'agent-message', form: 'relay', senderSessionId: 'session-sender' });
  assert.equal(message.content[0].text, 'Agent session-sender sent a message:\n{"purpose":"report"}');
  assert.throws(() => adapter.followup(row, 'forged', { source: { kind: 'agent-message', form: 'relay' } }), /exact sender/);
  await adapter.dispose();
});

test('manual messages have safe provenance and fresh UUIDs', () => {
  const a = createUserMessage('hello');
  assert.match(a.id, /^[\da-f-]{36}$/);
  assert.notEqual(a.id, createUserMessage('hello').id);
  assert.deepEqual({ ...a, id: 'id' }, {
    id: 'id', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' },
  });
  assert.throws(() => createUserMessage({ text: 'hello' }), /string/);
});

for (const role of ['Coordinator', 'Supervisor', 'Reviewer', 'Provisioner']) {
  test(`${role} gets only its own explicit tools, not inherited native or generic subagent`, async () => {
    const h = harness();
    const adapter = new HostAdapter(h.ctx);
    const row = await adapter.createRole(opts(h, role));
    assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map((s) => s.name), [`submit_${role}`]);
    assert.deepEqual(h.calls.restrict, [{ allow: [] }]);
    assert.deepEqual(h.calls.compose[0], [row.agent.ctx, h.rootAgent.ctx]);
    assert.equal(row.handle.agent, row.agent);
    const create = h.calls.create[0];
    assert.equal('parentAgent' in create, false);
    assert.equal(create.meta.isSeeded, false);
    assert.equal(create.meta.cwd, '/work');
    assert.equal(create.meta.origin, undefined);
    assert.equal(create.meta.parentSession, undefined);
    assert.equal(create.meta.delegationDepth, undefined);
    assert.equal('seed' in create, false);
    assert.equal('inheritedEventCount' in create, false);
    assert.equal(row.agent.messages.length, 0, 'setup never wakes the model');
    await assert.rejects(execute(row, 'subagent'), /not allowed/);
    assert.deepEqual(await execute(row, `submit_${role}`), { ok: true });
    await adapter.dispose();
    assert.deepEqual(h.calls.disposed, [`agent-${role}`]);
  });
}

test('Coordinator ask_user_question is exempt from the Agent native-tool assignment gate', () => {
  const h = harness(), adapter = new HostAdapter(h.ctx), agent = {};
  const row = { disposed: false, ready: true, error: null, agent, role: 'Coordinator',
    expected: new Set(['ask_user_question']), nativeNames: new Set(['ask_user_question']),
    submissionOnly: false, assignment: null, options: { canExecute: () => true } };
  assert.equal(adapter._denial(row, { agent, name: 'ask_user_question' }), undefined);
  const agentRow = { ...row, role: 'Agent', expected: new Set(['read']), nativeNames: new Set(['read']),
    assignment: { approved: false, status: 'executing' } };
  assert.match(adapter._denial(agentRow, { agent, name: 'read' }), /approved, executing/);
});

test('submission mode hides business schemas and denies stale calls without quarantining valid submission', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['read', 'bash'], assignment: { approved: true, status: 'executing' } }));
  adapter.setSubmissionOnly(row, true);
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(s => s.name), ['submit_Agent']);
  await assert.rejects(execute(row, 'read'), /disabled during result submission/);
  await assert.rejects(execute(row, 'bash'), /disabled during result submission/);
  assert.deepEqual(await execute(row, 'submit_Agent'), { ok: true });
  adapter.followup(row, 'Submit the existing result only.');
  assert.equal(row.ready, true);
  adapter.setSubmissionOnly(row, false);
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(s => s.name).sort(), ['bash', 'read', 'submit_Agent']);
  assert.deepEqual(await execute(row, 'read'), { ok: true });
  await adapter.dispose();
});

test('position permission is verified after creation, rechecked before tools, revoked across seats and safe to resume', async () => {
  const h = harness({ setupCreated(agent, options, resume) { if (!resume) agent.session.permission = 'workspace-write'; } });
  h.ctx.approval = { setPolicy(agent, name) { agent.session.policy = name; }, overrideOf: session => session.policy };
  const adapter = new HostAdapter(h.ctx);
  let allowed = false;
  const permission = { key: 'exact-grant', preset: 'danger-full-access', mode: session => session.permission,
    require() { if (!allowed) throw Object.assign(new Error('permission revoked'), { code: 'UNAUTHORIZED' }); } };
  const options = id => opts(h, 'Agent', { id, positionPermission: permission, nativeTools: ['bash'],
    tools: [tool('submit_result')], assignment: { approved: true, status: 'executing' } });
  await assert.rejects(adapter.createRole(options('before')), /permission revoked/);
  allowed = true;
  const first = await adapter.createRole(options('one'));
  const second = await adapter.resumeRole(options('two'));
  assert.equal(h.rootAgent.session.permission, 'workspace-write');
  for (const row of [first, second]) {
    assert.equal(row.agent.session.permission, permission.preset);
    assert.equal(row.agent.session.policy, 'never');
    await execute(row, 'bash');
  }
  first.agent.session.policy = 'ask';
  await assert.rejects(execute(first, 'bash'), /岗位权限已变化/);
  first.agent.session.policy = 'never';
  allowed = false;
  await assert.rejects(execute(first, 'bash'), /permission revoked/);
  adapter.refreshPosition(permission.key);
  for (const row of [first, second]) {
    assert.equal(row.agent.session.permission, 'read-only');
    await assert.rejects(execute(row, 'bash'), /permission revoked/);
    await execute(row, 'submit_result');
  }
  const resumed = await adapter.resumeRole(options('restored'));
  assert.equal(resumed.agent.session.permission, 'read-only');
  await assert.rejects(execute(resumed, 'bash'), /permission revoked/);
  allowed = true;
  adapter.refreshPosition(permission.key);
  for (const row of [first, second, resumed]) await execute(row, 'bash');
  await adapter.dispose();
});

test('a read-only position narrows full access even if the host offers no named read-only preset', async () => {
  const h = harness({ permission: 'danger-full-access' });
  h.ctx.approval = { setPolicy(agent, name) { agent.session.policy = name; }, overrideOf: session => session.policy };
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Agent', { positionPermission: {
    preset: 'read-only', mode: session => session.permission, require() {}, key: 'reader',
  }, nativeTools: ['read'], assignment: { approved: true, status: 'executing' } }));
  assert.equal(row.agent.session.permission, 'read-only');
  assert.deepEqual(h.calls.permission, []);
  await execute(row, 'read');
  row.agent.session.permission = 'danger-full-access';
  await assert.rejects(execute(row, 'read'), /岗位权限已变化/);
  await adapter.dispose();
});

test('Agent native tools require live approved executing assignment and inherit exact root permission', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  let current = { approved: false, status: 'executing' };
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['read'], assignment: () => current }));
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map((s) => s.name).sort(), ['read', 'submit_Agent']);
  assert.deepEqual(h.calls.permission, [['agent-Agent', 'workspace-write']]);
  await assert.rejects(execute(row, 'read'), /approved, executing/);
  current = { approved: true, status: 'executing' };
  assert.deepEqual(await execute(row, 'read'), { ok: true });
  current.status = 'submitted';
  await assert.rejects(execute(row, 'read'), /approved, executing/);
  assert.deepEqual(await execute(row, 'submit_Agent'), { ok: true }, 'role tool has separate host authorization');
  adapter.setAssignment(row, { approved: true, status: 'executing' });
  assert.deepEqual(await execute(row, 'read'), { ok: true });
  await adapter.dispose();
});

test('host authorizer is synchronous, exact-true, and checked again in the role tool body', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  let allowed = true;
  const row = await adapter.createRole(opts(h, 'Supervisor', { canExecute: () => allowed }));
  const definition = row.agent.ctx.tools.get('submit_Supervisor', row.agent);
  await assert.rejects(definition.execute({}, { agent: { id: row.id }, name: 'submit_Supervisor' }), /exact bound agent/);
  await assert.rejects(definition.execute({}, { name: 'submit_Supervisor' }), /exact bound agent/);
  await assert.rejects(definition.execute({}, { agent: row.agent, name: 'other' }), /name mismatch/);
  allowed = false;
  await assert.rejects(execute(row, 'submit_Supervisor'), /Host runtime denied/);
  allowed = Promise.resolve(true);
  await assert.rejects(execute(row, 'submit_Supervisor'), /Host runtime denied/);
  allowed = true;
  assert.deepEqual(await definition.execute({}, { agent: row.agent, name: 'submit_Supervisor' }), { ok: true });
  await adapter.dispose();
});

test('complete dynamic prompt stays framework-owned, followup uses validated factory', async () => {
  const h = harness();
  let text = 'first prompt {not a variable}';
  const prompt = () => text;
  const factoryCalls = [];
  const adapter = new HostAdapter(h.ctx, { createUserMessage(value) { factoryCalls.push(value); return createUserMessage(value); } });
  const row = await adapter.createRole(opts(h, 'Reviewer', { prompt }));
  const section = row.agent.ctx.state.sections.get('slot-agents-role');
  assert.equal(section.complete, true);
  assert.equal(section.interpolate, false);
  assert.equal(section.text, prompt);
  text = 'updated';
  assert.equal(section.text(), 'updated');
  const message = adapter.followup(row.agent, 'perform assignment');
  assert.deepEqual(factoryCalls, ['perform assignment']);
  assert.equal(row.agent.messages[0], message);
  await adapter.dispose();
});

test('malformed injected message cannot reach framework followup', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx, { createUserMessage: () => ({ role: 'user', content: [] }) });
  const row = await adapter.createRole(opts(h));
  assert.throws(() => adapter.followup(row, 'hello'), /valid text user message/);
  assert.equal(row.agent.messages.length, 0);
  await adapter.dispose();
});

test('writer collision before setup retries through guarded resume without creating a role', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const resume = h.ctx.agents.resume.bind(h.ctx.agents);
  let attempts = 0;
  h.ctx.agents.resume = async args => {
    if (!attempts++) throw new Error(`session "${args.resumeSessionId}" is already owned by an active write handle`);
    return resume(args);
  };
  const row = await adapter.resumeRole(opts(h, 'Provisioner', { presetId: 'slot-agents-worker' }));
  assert.equal(attempts, 2); assert.equal(row.ready, true); assert.equal(h.calls.create.length, 0);
  await adapter.dispose();
});

test('persistent live owner is never adopted, cancelled or disposed', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx), options = opts(h);
  const foreign = { id: options.id, cancel: assert.fail, dispose: assert.fail };
  h.ctx.agents.get = () => foreign;
  await assert.rejects(adapter.resumeRole(options), { code: 'ROLE_WRITER_BUSY', sessionId: options.id });
  assert.equal(h.calls.resume.length, 0); assert.equal(adapter.rows.size, 0);
  await adapter.dispose();
});

test('resume goes through authoritative resume setup without new seed or history', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.resumeRole(opts(h, 'Provisioner', { presetId: 'slot-agents-worker' }));
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.resume[0].resumeSessionId, row.id);
  assert.equal('seed' in h.calls.resume[0], false);
  assert.deepEqual(h.calls.mount[0], [row.agent.ctx, 'slot-agents-worker']);
  assert.equal(h.calls.compose.length, 0);
  await adapter.dispose();
});

test('own-scope subagent installed by created listener fails closed AFTER setup and disposes handle', async () => {
  const h = harness({ created: (agent) => { agent.ctx.tools.register(tool('subagent')); } });
  const adapter = new HostAdapter(h.ctx, { onError: (error) => h.calls.reports.push(error.message) });
  await assert.rejects(adapter.createRole(opts(h)), /schema mismatch; extra: subagent/);
  assert.deepEqual(h.calls.disposed, ['agent-Supervisor']);
  assert.ok(h.calls.reports[0].includes('role-safe preset'));
  assert.equal(adapter.rows.size, 0);
  await adapter.dispose();
});

test('the native root tolerates a late foreign tool while roles still quarantine dangerous delegation', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx, { onError: error => h.calls.reports.push(error.message) });
  const agent = h.makeAgent('root-session', 'slot-agents-worker');
  const row = await adapter.setupExisting(agent, { role: 'Coordinator', prompt: 'Coordinator prompt.',
    tools: [tool('flow_tasks')], nativeTools: [], canExecute: () => true });
  assert.equal(row.ready, true);
  // Another plugin registers a tool after we restricted the session. Our guard cannot
  // hide it, but it must not kill the whole Coordinator session either.
  agent.ctx.tools.register(tool('argon_inspect'));
  assert.equal(row.ready, true);
  assert.deepEqual(row.foreignTools, ['argon_inspect']);
  assert.deepEqual(await execute(row, 'flow_tasks'), { ok: true });
  await assert.rejects(execute(row, 'argon_inspect'), /not allowed/);
  // A dangerous delegation capability on a role is still a boundary failure.
  const role = await adapter.createRole(opts(h, 'Supervisor'));
  role.agent.ctx.tools.register(tool('subagent'));
  assert.equal(role.ready, false);
  await assert.rejects(execute(role, 'submit_Supervisor'), /quarantined/);
  await adapter.dispose();
});

test('a non-delegation Host tool attached to a role after creation is denied without quarantining the role', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx, { onError: error => h.calls.reports.push(error.message) });
  const role = await adapter.createRole(opts(h, 'Supervisor'));
  // DSH 0.3.0-rc.4 can auto-attach cua_run_code asynchronously after the role
  // session was composed. Public restrict cannot remove an own-scope plugin
  // tool, but it is outside our expected set and the Host guard denies it.
  role.agent.ctx.tools.register(tool('cua_run_code'));
  assert.equal(role.ready, true);
  assert.equal(role.error, undefined);
  assert.deepEqual(role.foreignTools, ['cua_run_code']);
  assert.equal(h.calls.reports.length, 0, 'harmless presentation drift must not quarantine every role');
  await assert.rejects(execute(role, 'cua_run_code'), /not allowed for role Supervisor/);
  assert.deepEqual(await execute(role, 'submit_Supervisor'), { ok: true });
  await adapter.dispose();
});

test('writable Host tool checks use the effective sandboxPolicy mode when the child preset derives to custom', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  h.globals.set('image_generate', tool('image_generate'));
  let mode = 'workspace-write';
  h.ctx.sandboxPolicy = { resolve({ session }) { assert.ok(session); return { mode }; } };
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['image_generate'], assignment: { approved: true, status: 'executing' } }));
  // DSH pins approval:never on a role, after which the permission preset
  // projection derives its display-only "custom" value for this child.
  row.agent.session.permission = 'custom';
  assert.equal(adapter._denial(row, { agent: row.agent, name: 'image_generate', arguments: {} }), undefined);
  mode = 'read-only';
  assert.match(adapter._denial(row, { agent: row.agent, name: 'image_generate', arguments: {} }), /requires writable root and Agent sessions/);
  await adapter.dispose();
});

test('a canExecute reason string is surfaced instead of the generic denial', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Supervisor', { canExecute: () => '工作流已暂停：请先恢复工作流' }));
  await assert.rejects(execute(row, 'submit_Supervisor'), /工作流已暂停/);
  const plain = await adapter.createRole(opts(h, 'Reviewer', { id: 'agent-Reviewer-2', canExecute: () => false }));
  await assert.rejects(execute(plain, 'submit_Reviewer'), /Host runtime denied this role action/);
  await adapter.dispose();
});

test('late own-scope capability quarantines agent even though restrict cannot hide its schema', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx, { onError: (error) => h.calls.reports.push(error.message) });
  const row = await adapter.createRole(opts(h));
  row.agent.ctx.tools.register(tool('subagent'));
  assert.equal(row.ready, false);
  assert.equal(row.agent.ctx.tools.schemas(row.agent).some((s) => s.name === 'subagent'), true);
  await assert.rejects(execute(row, 'subagent'), /quarantined/);
  await assert.rejects(execute(row, 'submit_Supervisor'), /quarantined/);
  assert.throws(() => adapter.followup(row, 'wake'), /not ready/);
  assert.equal(h.calls.reports.length, 1);
  await adapter.dispose();
});

test('later inherited capabilities remain masked without quarantining legitimate tools', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h));
  h.globals.set('late_native', tool('late_native'));
  h.emit('tools/change');
  assert.equal(row.ready, true);
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map((s) => s.name), ['submit_Supervisor']);
  await assert.rejects(execute(row, 'late_native'), /not allowed/);
  await adapter.dispose();
});

test('setupExisting binds the native Coordinator root without creating, owning, or disposing its agent', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.setupExisting(h.rootAgent, opts(h, 'Coordinator'));
  assert.equal(row.id, 'root');
  assert.equal(row.handle, undefined);
  assert.equal(h.calls.create.length, 0);
  assert.equal(h.calls.mount.length, 0);
  assert.deepEqual(h.rootAgent.ctx.tools.schemas(h.rootAgent).map((s) => s.name), ['submit_Coordinator']);
  adapter.followup(row, 'start');
  await row.dispose();
  assert.equal(h.rootAgent.ctx.state.sections.size, 0);
  assert.deepEqual(h.calls.disposed, []);
  await adapter.dispose();
});

test('an Agent host surface narrows to the signed tools without hiding its role tools', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['read', 'bash'], assignment: { approved: true, status: 'executing' } }));
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(schema => schema.name).sort(), ['bash', 'read', 'submit_Agent']);
  adapter.setNativeTools(row, ['read']);
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(schema => schema.name).sort(), ['read', 'submit_Agent'], 'only the granted native tool remains visible');
  await execute(row, 'read');
  await assert.rejects(execute(row, 'bash'), /UNKNOWN_TOOL/);
  adapter.setNativeTools(row, ['read']);
  assert.throws(() => adapter.setNativeTools(row, ['write']), /not granted to this Agent/);
  adapter.setNativeTools(row, []);
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(schema => schema.name), ['submit_Agent'], 'an empty grant leaves only role tools');
  await adapter.dispose();
});

test('reused Agents safely replace, expand and restore native tool sets', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Agent', { nativeTools: ['read', 'bash'], assignment: { approved: true, status: 'executing' } }));
  for (const names of [['read'], ['bash'], [], ['read'], ['read', 'bash']]) {
    adapter.setNativeTools(row, names);
    assert.equal(row.ready, true);
    assert.equal(row.error, undefined);
    assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(s => s.name).sort(), [...names, 'submit_Agent'].sort());
    adapter.followup(row, 'next task');
  }
  adapter.setSubmissionOnly(row, true);
  adapter.setNativeTools(row, ['bash']);
  adapter.setSubmissionOnly(row, false);
  assert.deepEqual(row.agent.ctx.tools.schemas(row.agent).map(s => s.name).sort(), ['bash', 'submit_Agent']);
  const restrict = row.agent.ctx.tools.restrict;
  row.agent.ctx.tools.restrict = () => { throw new Error('injected restriction failure'); };
  assert.throws(() => adapter.setNativeTools(row, ['read']), /injected/);
  row.agent.ctx.tools.restrict = restrict;
  assert.equal(row.ready, true);
  assert.deepEqual(row.nativeAllowed, ['bash']);
  adapter.followup(row, 'old surface remains usable');
  await adapter.dispose();
});

test('role reset distinguishes a clean session from unsupported or invalid isolation', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Reviewer'));
  assert.equal((await adapter.resetRoleContext(row)).status, 'unsupported');
  row.agent.session.append = () => {};
  assert.equal((await adapter.resetRoleContext(row)).status, 'unsupported');
  h.ctx.sessionQuery = { readSurface: async () => ({ events: [] }) };
  assert.deepEqual(await adapter.resetRoleContext(row), { status: 'already_clean' });
  h.ctx.sessionQuery.readSurface = async () => ({});
  assert.equal((await adapter.resetRoleContext(row)).status, 'failed');
  await adapter.dispose();
});

test('a failed native-root setup leaves no bound row, so the session can be bound again', async () => {
  const h = harness();
  h.rootAgent.ctx.tools.register(tool('subagent'));
  const adapter = new HostAdapter(h.ctx);
  await assert.rejects(adapter.setupExisting(h.rootAgent, opts(h, 'Coordinator')), /schema mismatch/);
  // The failure must not leave a quarantine guard behind: that row denies every
  // tool and blocks rebinding, which bricks the Coordinator session for good.
  assert.equal(adapter.rows.size, 0, 'failed setup keeps no denial row');
  assert.equal(h.calls.disposed.length, 0, 'the native agent itself is never disposed');
  h.rootAgent.ctx.state.own.delete('subagent');
  const row = await adapter.setupExisting(h.rootAgent, opts(h, 'Coordinator'));
  assert.equal(row.ready, true, 'the same session can be bound once the conflict is gone');
  await adapter.dispose();
});

test('unsafe role/native definitions fail before factory invocation', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  await assert.rejects(adapter.createRole(opts(h, 'Coordinator', { nativeTools: ['read'] })), /only the Agent role/);
  await assert.rejects(adapter.createRole(opts(h, 'Agent', { nativeTools: ['subagent'] })), /generic delegation/);
  await assert.rejects(adapter.createRole(opts(h, 'Supervisor', { tools: [{ name: 'bad' }] })), /output.schema\/render/);
  await assert.rejects(adapter.createRole(opts(h, 'Supervisor', { tools: [tool('subagent')] })), /invalid or duplicate/);
  assert.equal(h.calls.create.length, 0);
  await adapter.dispose();
});

test('unknown native names are never dropped or widened to unrestricted access', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  await assert.rejects(adapter.createRole(opts(h, 'Agent', { nativeTools: ['missing'] })), /unknown global tool/);
  assert.equal(h.calls.restrict.length, 0);
  await adapter.dispose();
});

for (const permission of ['custom', 'auto']) {
  test(`unmatched or automatic ${permission} permission is not escalated to danger-full-access`, async () => {
    const h = harness({ permission });
    const adapter = new HostAdapter(h.ctx);
    await assert.rejects(adapter.createRole(opts(h, 'Agent', { nativeTools: ['bash'] })), /select a concrete preset/);
    assert.deepEqual(h.calls.permission, []);
    await adapter.dispose();
  });
}

test('setup callback commit belongs to framework and executes before created announcement', async () => {
  const sequence = [];
  const h = harness({ created: () => sequence.push('created') });
  const adapter = new HostAdapter(h.ctx);
  await adapter.createRole(opts(h, 'Provisioner', { setup: () => {
    sequence.push('setup');
    return { commit() { sequence.push('commit'); } };
  } }));
  assert.deepEqual(sequence, ['setup', 'commit', 'created']);
  await adapter.dispose();
});

test('setup failure rolls factory back and removes plugin effects', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  await assert.rejects(adapter.createRole(opts(h, 'Supervisor', { setup() { throw new Error('setup failed'); } })), /setup failed/);
  assert.deepEqual(h.calls.disposed, ['agent-Supervisor']);
  assert.equal(adapter.rows.size, 0);
  await adapter.dispose();
});

test('duplicate bindings and same-id foreign agents are rejected', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h));
  await assert.rejects(adapter.createRole(opts(h)), /already bound/);
  assert.throws(() => adapter.followup({ id: row.id }, 'hi'), /not bound/);
  assert.throws(() => adapter.setAssignment({ id: row.id }, {}), /not bound/);
  await adapter.dispose();
});

test('failed handle drain leaves the agent guarded and reports cleanup failure', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h));
  row.handle.dispose = async () => { throw new Error('drain failed'); };
  await assert.rejects(adapter.dispose(), /cleanup failed/);
  await assert.rejects(execute(row, 'submit_Supervisor'), /quarantined/);
  assert.equal(row.agent.ctx.state.guards.size, 1);
  assert.equal(row.agent.ctx.state.restrictions.size, 1);
});

test('plugin-owned effect tears down handles and is idempotent', async () => {
  const h = harness();
  const adapter = new HostAdapter(h.ctx);
  const b = await adapter.createRole(opts(h));
  await adapter.createRole(opts(h, 'Reviewer'));
  await h.effects[0]();
  assert.equal(adapter.rows.size, 0);
  assert.deepEqual(h.calls.disposed.sort(), ['agent-Reviewer', 'agent-Supervisor']);
  await b.dispose();
  await adapter.dispose();
  assert.equal(h.calls.disposed.length, 2);
  await assert.rejects(adapter.createRole(opts(h)), /disposed/);
});

test('context usage reads aggregate session projections without touching history', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const calls = [];
  h.ctx.sessionQuery = {
    async observeSession(id, options) {
      calls.push([id, options]);
      if (id === 'missing') throw new Error('gone');
      return { projections: { values: { contextPressure: { projectedTokens: 50000, contextWindow: 200000 } } } };
    },
  };
  assert.deepEqual(await adapter.contextUsage('role-1'), { usedTokens: 50000, contextWindow: 200000, percent: 25 });
  assert.equal(await adapter.contextUsage('missing'), null);
  assert.equal(await adapter.contextUsage(''), null);
  assert.deepEqual(calls[0], ['role-1', { projectionMode: 'all' }]);
});

test('resetRoleContext replaces the visible surface without changing session identity', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Reviewer'));
  const appends = [];
  row.agent.session.append = (type, data, options) => { appends.push({ type, data, options, id: row.agent.session.id }); return { seq: 9 }; };
  h.ctx.sessionQuery = { async readSurface() { return { events: [
    { seq: 0, type: 'user/message', time: 1, data: {} },
    { seq: 1, type: 'assistant/message', time: 2, data: {} },
    { seq: 2, type: 'tool/result', time: 3, data: {} },
    { seq: 3, type: 'system/message', time: 4, data: {} },
  ] }; } };
  assert.deepEqual(await adapter.resetRoleContext(row), { status: 'reset_done', prepared: 1 });
  assert.deepEqual(appends, [], 'preparing during pre-step must not append before step/start');
  assert.deepEqual(await adapter.commitRoleContextReset(row, { turn: 2, step: 1 }), { status: 'reset_done' });
  assert.deepEqual(appends.map(item => item.type), ['developer/message']);
  const reset = appends[0];
  assert.equal(reset.data.turn, 2);
  assert.equal(reset.data.step, 1);
  assert.equal(reset.data.message.role, 'developer');
  assert.equal(reset.data.message.source.kind, 'slot-agents-context-reset');
  assert.equal(reset.data.message.content.length, 0);
  assert.deepEqual(reset.options.surfaceOp, { op: 'replace', startSeq: 0, endSeq: 2 });
  assert.deepEqual(reset.options.sourceEventSeqs, [0, 1, 2]);
  assert.deepEqual(await adapter.commitRoleContextReset(row, { turn: 2, step: 1 }), { status: 'already_clean' });
  assert.deepEqual(await adapter.resetRoleContext(row), { status: 'reset_done', prepared: 1 }, 'a later reset remains possible');
  assert.equal(appends.length, 1, 'the second reset waits for its own open step');
  assert.deepEqual(await adapter.commitRoleContextReset(row, { turn: 3, step: 1 }), { status: 'reset_done' });
  const second = appends.at(-1);
  assert.equal(second.type, 'developer/message');
  assert.equal(second.data.turn, 3);
  assert.deepEqual(second.options.surfaceOp, { op: 'replace', startSeq: 0, endSeq: 2 });
});

test('a deferred reviewer reset retires the whole tool exchange, not just its call', async () => {
  // Regression: a reset committed before the Host appends the tool result left a
  // tool/result with no matching assistant tool call, which the provider rejects
  // ("DeepSeek Messages tool result has no matching call") for the whole session.
  // The reset now runs on the next turn's pre-step; every visible node of the
  // previous exchange — assistant tool call AND its result — must be shadowed.
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Reviewer'));
  const appends = [];
  row.agent.session.append = (type, data, options) => { appends.push({ type, data, options }); return { seq: 10 }; };
  h.ctx.sessionQuery = { async readSurface() { return { events: [
    { seq: 0, type: 'system/message', time: 1, data: { message: { role: 'system', content: [] } } },
    { seq: 1, type: 'user/message', time: 2, data: { content: [] } },
    { seq: 2, type: 'assistant/message', time: 3, data: { message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1' }] } } },
    { seq: 3, type: 'tool/call', time: 4, data: { callId: 'call-1', name: 'submit_review' } },
    { seq: 4, type: 'tool/result', time: 5, data: { message: { role: 'tool', toolCallId: 'call-1', content: [] } } },
    { seq: 5, type: 'step/end', time: 6, data: { turn: 1, step: 1 } },
    { seq: 6, type: 'turn/end', time: 7, data: { turn: 1, reason: { kind: 'completed' } } },
    { seq: 7, type: 'turn/start', time: 8, data: { turn: 2 } },
  ] }; } };
  assert.deepEqual(await adapter.resetRoleContext(row), { status: 'reset_done', prepared: 2 });
  assert.deepEqual(appends, [], 'no developer/message may precede step/start');
  assert.deepEqual(await adapter.commitRoleContextReset(row, { turn: 2, step: 1 }), { status: 'reset_done' });
  assert.ok(appends.length >= 1);
  const shadowed = new Set(appends.flatMap(item => item.options.sourceEventSeqs));
  for (const seq of [1, 2, 4]) assert.ok(shadowed.has(seq), `visible message ${seq} must be retired`);
  assert.ok(!shadowed.has(0), 'the system prompt stays visible');
  assert.ok(appends.every(item => item.type === 'developer/message' && item.data.message.content.length === 0));
  assert.ok(appends.every(item => item.data.turn === 2 && item.data.step === 1),
    'each replacement belongs to the step that is actually open when it is committed');
});

test('root Coordinator can ask users but delegates all file tools to subordinate roles', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  for (const name of ['glob', 'grep', 'ask_user_question']) h.globals.set(name, tool(name));
  const row = await adapter.setupExisting(h.rootAgent, opts(h, 'Coordinator', { id: 'root' }));
  assert.equal(row.role, 'Coordinator');
  assert.deepEqual(h.rootAgent.ctx.tools.schemas(h.rootAgent).map(schema => schema.name).sort(), ['ask_user_question', 'submit_Coordinator']);
  await h.rootAgent.ctx.tools.execute({ agent: h.rootAgent, name: 'ask_user_question', arguments: {} });
  for (const name of ['read', 'glob', 'grep', 'bash', 'subagent']) {
    await assert.rejects(h.rootAgent.ctx.tools.execute({ agent: h.rootAgent, name, arguments: {} }), /delegate file work to subordinate roles/);
  }
  await adapter.dispose();
});

test('a guard exception keeps its underlying cause while remaining fail-closed', async () => {
  const h = harness(), adapter = new HostAdapter(h.ctx);
  const row = await adapter.createRole(opts(h, 'Agent', {
    nativeTools: ['read'],
    assignment: { approved: true, status: 'executing' },
    canExecute() { throw new Error('policy runtime unavailable at lookup'); },
  }));
  const reason = adapter._denial(row, { agent: row.agent, name: 'read' });
  assert.match(reason, /^Host runtime authorization failed: policy runtime unavailable at lookup$/);
  await assert.rejects(execute(row, 'read'), /Host runtime authorization failed: policy runtime unavailable/);
  await adapter.dispose();
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createToolRegistry } from '../../src/core/tool-registry.js';
import { createSupervisedModuleSpec, normalizeModuleSpec } from '../../src/module/spec.js';
import { createExecutionPlan } from '../../src/module/execution-plan.js';
import { dispatchWork } from '../../src/runtime/provisioning-service.js';

const exact = ({ id, revision, hash }) => ({ id, revision, hash });
const permissions = { preset: 'read-only' };

async function workspaceConversation(t, toolRegistry) {
  const c = await conversation(t, { seed: false, toolRegistry });
  const ctx = c.runtime.ctx;
  ctx.permissionPresets = { current: () => 'workspace-write', resolve: sandbox => ({ sandbox }) };
  const get = ctx.get;
  ctx.get = name => name === 'sandboxPolicy' ? {
    resolve: ({ session }) => ({ mode: session === c.agent.session ? 'workspace-write' : 'read-only', workspaceRoot: c.workspace }),
  } : get(name);
  return c;
}

test('position presets are exact, Agent-only and do not add defaults to historical modules', () => {
  const base = createSupervisedModuleSpec();
  const withPermissions = (value, role = 'Agent') => normalizeModuleSpec({ ...base, positions: {
    ...base.positions, worker: { role, permissions: value },
  } });
  assert.ok(!Object.hasOwn(base.positions.worker, 'permissions'));
  for (const preset of ['inherit', 'read-only', 'workspace-write', 'danger-full-access']) {
    const normalized = withPermissions({ preset });
    assert.deepEqual(normalized.positions.worker.permissions, { preset });
    assert.deepEqual(normalizeModuleSpec(normalized), normalized);
    delete normalized.positions.worker.permissions;
    assert.deepEqual(normalized, base);
  }
  for (const invalid of [null, 'read-only', [], {}, { preset: 'auto' }, { preset: 'custom' },
    { preset: ' read-only' }, { preset: true }, { preset: ['inherit'] }, { ...permissions, grant: true }]) {
    assert.throws(() => withPermissions(invalid), /positions\.worker\.permissions/);
  }
  for (const role of ['Coordinator', 'Supervisor', 'Provisioner', 'Reviewer', 'Clerk']) {
    assert.throws(() => withPermissions({ preset: 'inherit' }, role), /permissions.*Agent/);
  }
});

test('read-only seat filters scripts and effectful Host tools in preview, plan, dispatch and guard without narrowing peers', async t => {
  const registry = createToolRegistry([{ name: 'archive', effects: ['read'] }, { name: 'remote_lookup', effects: ['read', 'network'] }]);
  const c = await workspaceConversation(t, registry);
  const script = { description: 'Never run', entry: 'check.mjs', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } };
  const files = { 'check.mjs': 'throw new Error("the test must never execute this script")' };
  const skill = await c.library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'position-skill', context: 'Keep this text', tools: { check: script } }, { files });
  const tool = await c.library.put('tools', { format: 'slot-agents/tool', version: 1, id: 'position-tool', ...script }, { files });
  const safe = ['read', 'read_image', 'archive'];
  const blocked = ['write', 'edit', 'bash', 'image_generate', 'remote_lookup', 'local_check', 'external_check'];
  const module = createSupervisedModuleSpec({ id: 'mixed-permissions', tools: { allow: [...safe, ...blocked] } });
  module.tools = { local_check: script, external_check: { source: 'library', ref: exact(tool) } };
  module.positions.worker.skills = [exact(skill)];
  module.positions.writer = structuredClone(module.positions.worker);
  module.positions.worker.permissions = permissions;
  const plan = createExecutionPlan(module, registry);
  assert.deepEqual(plan.positions.worker.tools.allow, safe);
  assert.deepEqual(plan.module.positions.worker.tools.allow, [...safe, ...blocked], 'do not rewrite the authored module');
  const ref = exact(await c.library.put('modules', module, { files }));
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: ref, alias: 'mixed' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const seats = c.runtime.instanceSessions(c.root, instanceId);
  const worker = seats.find(seat => seat.position === 'worker');
  const writer = seats.find(seat => seat.position === 'writer');
  assert.deepEqual(worker.row.options.nativeTools, safe);
  assert.deepEqual(worker.packageTools, []);
  assert.equal(worker.skillContext[0].context, 'Keep this text');
  assert.equal(writer.packageTools.length, 3);
  const preview = await c.invoke('Coordinator', 'preview_capabilities', { instanceId });
  const seat = preview.seats.find(item => item.position === 'worker');
  assert.deepEqual(seat.eligible, safe);
  assert.deepEqual(seat.hidden.filter(item => item.code === 'READ_ONLY_POSITION').map(item => item.tool), blocked);
  assert.ok(preview.seats.find(item => item.position === 'writer').eligible.includes('write'));
  // Model a stale cached tool surface: visibility and guards must not rely
  // solely on successful filtering at initial role creation.
  worker.packageTools = writer.packageTools;
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Read the input' });
  const record = c.root.registry.callRecord(call.callId);
  assert.ok(!record.readOnly);
  assert.deepEqual(c.runtime.nativeToolScope(c.root, worker, record), safe);
  const projected = await c.runtime.callProjection(c.root, call.callId, 'supervisor');
  const position = projected.positions.find(item => item.name === 'worker');
  assert.deepEqual(position.tools.allow, safe);
  assert.deepEqual(position.packageTools, []);
  assert.deepEqual(projected.governance.agentSeats.find(item => item.position === 'worker').packageTools, []);
  assert.equal(projected.positions.find(item => item.name === 'writer').packageTools.length, 3);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['Read the input'] } }, { instanceId });
  const review = c.member('Reviewer', instanceId).row.messages.at(-1).inputs;
  assert.deepEqual(review.definition.context.executionTools, safe);
  assert.ok(review.executionToolContracts.every(contract => safe.includes(contract.name)));
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const exec = { agent: worker.row.agent, signal: new AbortController().signal };
  for (const name of safe) assert.equal(worker.row.options.canExecute(name, exec), true);
  for (const name of ['write', 'bash', 'remote_lookup', ...worker.packageTools.map(tool => tool.name)]) {
    assert.match(worker.row.options.canExecute(name, exec), /READ_ONLY_POSITION/);
    const stale = { definition: { context: { executionTools: [name] } } };
    await assert.rejects(dispatchWork(c.runtime, c.root, record, stale, worker), /Read-only work/);
  }
});

test('a read-only child entry is narrowed at parent review and at direct leaf execution', async t => {
  const c = await workspaceConversation(t);
  const parent = createSupervisedModuleSpec({ id: 'parent' });
  parent.limits = { delegateSupervisor: true };
  const leaf = await c.library.put('modules', { format: 'slot-agents/module', version: 1, id: 'leaf', entry: 'reader',
    positions: { reader: { role: 'Agent', permissions, tools: { allow: ['read', 'write'] } } } });
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: parent, alias: 'parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Delegate' });
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(leaf), alias: 'child' }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const reader = c.member('Agent', child.instanceId);
  reader.packageTools = [{ name: 'skill0__stale' }];
  await c.invoke('Supervisor', 'call_children', { calls: [{ instanceId: child.instanceId, objective: 'Inspect' }] }, { instanceId });
  const review = c.member('Reviewer', instanceId).row.messages.at(-1).inputs;
  assert.equal(review.childCallScope.readOnly, true);
  assert.deepEqual(review.definition.context.executionTools, ['read']);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const exec = { agent: reader.row.agent, signal: new AbortController().signal };
  assert.equal(reader.row.options.canExecute('read', exec), true);
  for (const name of ['write', 'skill0__stale']) assert.match(reader.row.options.canExecute(name, exec), /READ_ONLY_POSITION/);
});

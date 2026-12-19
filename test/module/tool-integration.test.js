import test from 'node:test';
import assert from 'node:assert/strict';
import { Config } from '../../src/plugin.js';
import { createToolRegistry, defaultToolRegistry, createExecutionPlan, createSupervisedModuleSpec, MODULE_ROLE_TOOLS } from '../../src/index.js';
import { conversation } from '../support/conversation.js';
import { HostAdapter } from '../../src/runtime/host-adapter.js';

const tools = [{ name: 'project_lookup', effects: ['read'] }, { name: 'project_publish', effects: ['external-write'] }];
const registry = createToolRegistry(Config({ hostTools: tools }).hostTools);
const module = createSupervisedModuleSpec({ id: 'project', tools: { allow: tools.map(t => t.name), deny: [] } });

test('profile grants are isolated, immutable and cannot override management tools', () => {
  assert.throws(() => createExecutionPlan(module), /Unknown tool/);
  assert.equal(createExecutionPlan(module, registry).roles.Agent, 'worker');
  assert.equal(defaultToolRegistry.has('project_lookup'), false);
  assert.throws(() => registry.get('project_lookup').effects.push('write'));
  for (const name of [...Object.values(MODULE_ROLE_TOOLS).flat(), 'ask_user_question', 'subagent', 'read', 'plugin_manager']) {
    assert.throws(() => createToolRegistry([{ name, effects: ['read'] }]), name);
  }
  assert.throws(() => createToolRegistry([...tools, tools[0]]));
  assert.throws(() => createToolRegistry([{ name: 'exec', effects: [] }]));
});

for (const readOnly of [true, false]) test(`configured tools reach reviewed work, readOnly=${readOnly}`, async t => {
  const c = await conversation(t, { seed: false, toolRegistry: registry });
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module, alias: 'project' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Look up project', readOnly });
  const worker = c.member('Agent', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['Look up project'] } }, { instanceId });
  const plan = c.member('Reviewer', instanceId).row.messages.at(-1).inputs.definition.context;
  assert.deepEqual(plan.executionTools, readOnly ? ['project_lookup'] : tools.map(t => t.name));
});

test('host binding is not transferable across provider replacement', () => {
  const tool = { name: 'project_lookup' };
  let current = tool;
  const adapter = new HostAdapter({ tools: { get: () => current } }, { lifecycleOwnedByRuntime: true, toolRegistry: registry });
  const agent = {}, nativeNames = new Set([tool.name]);
  const row = { ready: true, agent, role: 'Agent', nativeNames, expected: nativeNames, options: {},
    assignment: { approved: true, status: 'executing' }, pinned: new Map([[tool.name, tool]]) };
  const guard = () => adapter._denial(row, { agent, name: tool.name });
  assert.equal(guard(), undefined);
  current = { ...tool };
  assert.ok(guard());
  current = undefined;
  assert.ok(guard());
});

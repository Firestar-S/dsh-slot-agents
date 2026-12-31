import test from 'node:test';
import assert from 'node:assert/strict';
import { createFileEditingModuleSpec, createSupervisedModuleSpec, normalizeModuleSpec } from '../../src/index.js';
import { buildRolePrompt } from '../../src/runtime/role-prompts.js';
import { conversation } from '../support/conversation.js';

test('file editing template is separate from text-only and preserves explicit grants and denials', () => {
  const module = createFileEditingModuleSpec();
  assert.deepEqual(module.positions.worker.tools.allow, ['read', 'glob', 'grep', 'write', 'edit']);
  module.positions.worker.tools.allow.pop();
  assert.ok(createFileEditingModuleSpec().positions.worker.tools.allow.includes('edit'));
  assert.deepEqual(createSupervisedModuleSpec().positions.worker.tools.allow, []);
  for (const allow of [[], ['edit'], ['read', 'write'], ['read', 'edit', 'write']]) {
    const tools = { allow, deny: allow.includes('write') ? ['edit'] : [] };
    const explicit = createFileEditingModuleSpec({ tools });
    assert.deepEqual(normalizeModuleSpec(explicit).positions.worker.tools, tools);
  }
  assert.deepEqual(normalizeModuleSpec(module).positions.worker.tools.allow, ['read', 'glob', 'grep', 'write']);
  for (const role of ['Coordinator', 'Supervisor']) assert.match(buildRolePrompt({ role }), /write、edit/);
  assert.match(buildRolePrompt({ role: 'Agent' }), /优先用 edit.*截断/);
});

test('file editing template grants edit through actual reviewed execution, never overrides explicit deny', async t => {
  const c = await conversation(t, { seed: false });
  for (const denied of [false, true]) {
    const module = createFileEditingModuleSpec();
    if (denied) module.positions.worker.tools.deny.push('edit');
    const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module, alias: denied ? 'denied' : 'editor' });
    await c.invoke('Provisioner', 'fulfill_provision');
    await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'update an existing file' });
    const worker = c.member('Agent', instanceId);
    await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['Update source'] } }, { instanceId });
    await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
    const exec = { agent: worker.row.agent, arguments: { file_path: 'example.js', old_string: 'value5800', new_string: 'updated' } };
    assert.equal(c.runtime.authorized(c.root, worker, 'edit', exec), !denied);
    assert.equal(c.runtime.authorized(c.root, worker, 'bash', exec), false);
  }
});

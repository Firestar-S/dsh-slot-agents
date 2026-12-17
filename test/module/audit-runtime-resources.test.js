import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

test('audit: module checks and instantiation resolve fixed resources before registry changes', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'missing-fixed-resource' });
  module.positions.supervisor.documents = [{ id: 'missing', revision: 1, hash: '0'.repeat(64) }];
  const entry = await c.library.put('modules', module);
  const before = c.state();
  await c.reject('Coordinator', 'check_module', { module: exact(entry) }, /missing|Unknown/i);
  await c.reject('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'bad-resource' }, /missing|Unknown/i);
  assert.deepEqual(c.state(), before);
});

test('audit: governance roles receive fixed resource context but Reviewer does not', async t => {
  const c = await conversation(t);
  const document = await c.library.put('documents', { format: 'slot-agents/document', version: 1, id: 'fixed-guide', text: 'FIXED_DOCUMENT_CONTEXT' });
  const skill = await c.library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'fixed-skill', context: 'FIXED_SKILL_CONTEXT', tools: {} });
  const module = createSupervisedModuleSpec({ id: 'governance-context' });
  for (const role of ['supervisor', 'provisioner', 'reviewer']) {
    module.positions[role].documents = [exact(document)];
    module.positions[role].skills = [exact(skill)];
  }
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'context' });
  await c.invoke('Provisioner', 'fulfill_provision');
  for (const role of ['Supervisor', 'Provisioner']) {
    const member = c.member(role, created.instanceId);
    assert.match(member.row.options.prompt, /FIXED_DOCUMENT_CONTEXT/);
    assert.match(member.row.options.prompt, /FIXED_SKILL_CONTEXT/);
    assert.deepEqual(member.row.options.nativeTools, []);
  }
  const reviewer = c.member('Reviewer', created.instanceId);
  // Signed documents are reference text the Reviewer may read; skill context and
  // the module-wide context stay excluded.
  assert.match(reviewer.row.options.prompt, /FIXED_DOCUMENT_CONTEXT/);
  assert.doesNotMatch(reviewer.row.options.prompt, /FIXED_SKILL_CONTEXT/);
});

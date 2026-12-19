import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { isReadOnlyToolSet } from '../../src/module/review-policy.js';
import { HostAdapter } from '../../src/runtime/host-adapter.js';

const media = ['read_image', 'image_generate'];
for (const readOnly of [false, true]) {
  test(`native image tools reach Agent and reviewed work with readOnly=${readOnly}`, async t => {
    const c = await conversation(t, { seed: false });
    const module = createSupervisedModuleSpec({ id: 'images', tools: { allow: media, deny: [] } });
    const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module, alias: 'images' });
    await c.invoke('Provisioner', 'fulfill_provision');
    await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Inspect candidate', readOnly });
    const worker = c.member('Agent', instanceId);
    assert.deepEqual(worker.row.options.nativeTools, media);
    await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['Inspect candidate'] } }, { instanceId });
    const reviewer = c.member('Reviewer', instanceId);
    assert.deepEqual(reviewer.row.options.nativeTools, []);
    const { executionTools } = reviewer.row.messages.at(-1).inputs.definition.context;
    assert.deepEqual(executionTools, readOnly ? ['read_image'] : media);
    assert.equal(isReadOnlyToolSet(executionTools), readOnly);
  });
}

test('generation guard checks both live permission bundles; read_image remains usable', () => {
  const permissionPresets = { current: session => session.mode, resolve: sandbox => ({ sandbox }) };
  const adapter = new HostAdapter({ permissionPresets }, { lifecycleOwnedByRuntime: true });
  const agent = { session: { mode: 'workspace-write' } };
  const rootAgent = { session: { mode: 'workspace-write' } };
  const row = { ready: true, agent, role: 'Agent', nativeNames: new Set(media), expected: new Set(media),
    options: { rootAgent }, assignment: { approved: true, status: 'executing' } };
  const denial = name => adapter._denial(row, { agent, name });
  assert.equal(denial('image_generate'), undefined);
  for (const subject of [agent, rootAgent]) {
    subject.session.mode = 'read-only';
    assert.match(denial('image_generate'), /writable/);
    assert.equal(denial('read_image'), undefined);
    subject.session.mode = 'workspace-write';
  }
  row.assignment.approved = false;
  assert.match(denial('image_generate'), /approved/);
});

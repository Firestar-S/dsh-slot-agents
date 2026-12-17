import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

test('readOnly narrows every reviewed Agent work order to read/glob/grep', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'read-only-call', tools: { allow: ['read', 'glob', 'grep', 'write', 'edit', 'bash'], deny: [] } });
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'read-only' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Read only', readOnly: true });
  assert.equal(call.status, 'running');
  const view = await c.invoke('Coordinator', 'inspect_call', { callId: call.callId });
  assert.equal(view.readOnly, true);
  const worker = c.member('Agent', created.instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['read the target'] } }, { instanceId: created.instanceId });
  const review = c.member('Reviewer', created.instanceId).row.messages.at(-1);
  assert.deepEqual(review.inputs.definition.context.executionTools, ['read', 'glob', 'grep']);
});

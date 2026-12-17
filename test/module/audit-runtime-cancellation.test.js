import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
test('audit: cancelled workers return to idle seats after turn end without retiring the instance', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'cancel-seats' });
  module.limits.maxSubordinates = 1;
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'seats' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  for (let index = 0; index < 2; index++) {
    const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: `Cancel round ${index}` });
    const worker = c.member('Agent', instanceId);
    await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Work' }] } }, { instanceId });
    await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
    await c.invoke('Coordinator', 'cancel_call', { callId: call.callId });
    await c.afterTurn('Agent', instanceId);
    assert.equal(worker.row.disposed, false);
    assert.equal(c.runtime.members.has(worker.id), true);
    assert.equal(worker.busy, false);
    assert.equal(c.root.registry.instance(instanceId).status, 'idle');
  }
});

test('audit: cancelling parent also cancels a nested instantiation ledger task', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'cancel-creation' }); module.limits.delegateSupervisor = true;
  const entry = await c.library.put('modules', module);
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Create child' });
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(entry), alias: 'child' }, { instanceId });
  const task = c.root.ledger.listTasks().find(task => task.definition.context?.instanceId === child.instanceId);
  await c.invoke('Coordinator', 'cancel_call', { callId: call.callId });
  assert.equal(c.root.ledger.getTask(task.id).status, 'cancelled');
  await c.afterTurn('Reviewer', instanceId);
  assert.equal(c.root.registry.callRecord(call.callId).status, 'cancelled');
});

test('audit: Supervisor cannot reuse another active parallel call while it waits for work', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'call-owner' });
  const entry = await c.library.put('modules', module);
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'call-owner' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const first = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'First work' });
  const worker = c.member('Agent', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Work' }] } }, { instanceId });
  const second = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Second work' });
  const firstOwner = c.root.ledger.getTask(c.root.registry.callRecord(first.callId).taskId).boundAgentId;
  const secondOwner = c.root.ledger.getTask(c.root.registry.callRecord(second.callId).taskId).boundAgentId;
  assert.notEqual(firstOwner, secondOwner);
});

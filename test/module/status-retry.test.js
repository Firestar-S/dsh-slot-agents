import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { cancelTask, pauseTask, previewCancel, resumeTask } from '../../src/runtime/task-control.js';
import { conversation } from '../support/conversation.js';

test('list_active_tasks preserves task-level pause, resume and cancellation independently of the root', async t => {
  const c = await conversation(t, { seed: false });
  const taskId = 'controlled';
  c.root.context.state.tasks.push({ id: taskId, state: 'active', createdAt: 1, callIds: [], instanceIds: [] });
  async function check(status, paused, cancelled, dispatchAllowed) {
    const listed = await c.invoke('Coordinator', 'list_active_tasks');
    assert.equal(listed.root.dispatchAllowed, true);
    const task = listed.tasks.find(item => item.id === taskId);
    assert.equal(task.status, status);
    assert.equal(task.paused, paused);
    assert.equal(task.cancelled, cancelled);
    assert.equal(task.dispatchAllowed, dispatchAllowed);
  }
  await pauseTask(c.runtime, c.root.id, { taskId }, c.agent);
  await check('paused', true, false, false);
  await resumeTask(c.runtime, c.root.id, { taskId }, c.agent);
  await check('active', false, false, true);
  const { fingerprint } = await previewCancel(c.runtime, c.root.id, { taskId }, c.agent);
  await cancelTask(c.runtime, c.root.id, { taskId, expectedHash: fingerprint }, c.agent);
  await check('cancelled', false, true, false);
});

test('taskStatus distinguishes terminal failures, rejected outputs and pending acceptance from completion', () => {
  for (const [status, acceptance, expected, pending] of [
    ['failed', 'pending', 'failed', 0],
    ['cancelled', 'pending', 'cancelled', 0],
    ['indeterminate', 'pending', 'indeterminate', 0],
    ['succeeded', 'rejected', 'rejected', 0],
    ['succeeded', 'pending', 'awaiting-acceptance', 1],
    ['succeeded', 'accepted', 'complete', 0],
  ]) {
    const root = { record: { moduleCalls: [{ id: 'top', status, acceptance }] } };
    const task = ModuleRuntime.prototype.taskStatus(root, { callIds: ['top'] });
    assert.equal(task.status, expected, `${status}/${acceptance}`);
    assert.equal(task.openCalls, 0);
    assert.equal(task.awaitingAcceptance, pending, `${status}/${acceptance}`);
  }
});

for (const declared of [false, true]) {
  test(`aggressive provisioning retry ${declared ? 'preserves a matching composition approval' : 'requires fresh review for an ad-hoc child'}`, async t => {
    const c = await conversation(t, { seed: false });
    const child = createSupervisedModuleSpec({ id: 'child' });
    child.interface.inputs.scope = { type: 'string', binding: 'instance', required: true };
    const { id, revision, hash } = await c.library.put('modules', child);
    const module = { id, revision, hash }, bindings = { scope: 'fixed' };
    const parent = createSupervisedModuleSpec({ id: 'parent' });
    parent.limits = { delegateSupervisor: true, reviewPolicy: 'aggressive' };
    if (declared) parent.uses.child = { module, bindings };
    const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { alias: 'parent', module: parent });
    await c.invoke('Provisioner', 'fulfill_provision');
    await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Delegate to the child' });
    const created = await c.invoke('Supervisor', 'instantiate_module', { alias: 'child', module, bindings }, { instanceId });
    if (!declared) await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });

    const provisioner = c.member('Provisioner', instanceId);
    const originalTask = provisioner.assignment.taskId;
    const createRole = c.adapter.createRole;
    c.adapter.createRole = async () => { throw new Error('simulated child creation failure'); };
    try {
      await c.reject('Provisioner', 'fulfill_provision', {}, /simulated child creation failure/, { instanceId });
    } finally {
      c.adapter.createRole = createRole;
    }
    await c.afterTurn('Provisioner', instanceId);
    await c.invoke('Supervisor', 'retry_instantiation', { instanceId: created.instanceId }, { instanceId });

    const reviewer = c.member('Reviewer', instanceId);
    assert.equal(reviewer.busy, !declared);
    assert.equal(provisioner.busy, declared);
    const assignment = (declared ? provisioner : reviewer).assignment;
    assert.equal(assignment.targetInstanceId, created.instanceId);
    assert.notEqual(assignment.taskId, originalTask);
    const retry = c.root.ledger.getTask(assignment.taskId);
    if (declared) {
      assert.ok(retry.signatures.some(s => s.policyId === 'exact-use-instantiate'));
    } else {
      assert.equal(retry.status, 'draft');
      assert.deepEqual(retry.signatures, []);
      assert.equal(retry.dispatch, null);
      await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
    }
    await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
    assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
  });
}

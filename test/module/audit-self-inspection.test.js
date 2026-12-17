import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function createTeam(c, alias, entry) {
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  return created.instanceId;
}

test('Supervisor reads its current instance and call without taking Coordinator ownership', async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const instanceId = await createTeam(c, 'self', entry);
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Inspect assigned work' });
  const supervisor = c.member('Supervisor', instanceId);
  const beforeOwner = c.root.registry.instance(instanceId).ownerId;
  assert.equal(beforeOwner, c.root.id);
  assert.notEqual(beforeOwner, supervisor.id);

  const instance = await c.invoke('Supervisor', 'inspect_instance', { instanceId }, { instanceId, end: false });
  const inspectedCall = await c.invoke('Supervisor', 'inspect_call', { callId: call.callId }, { instanceId, end: false });
  assert.equal(instance.id, instanceId);
  assert.equal(inspectedCall.id, call.callId);
  assert.equal(inspectedCall.instanceId, instanceId);
  assert.equal(instance.ownerId, undefined, 'model view omits Host-owned ownership metadata');
  assert.equal(inspectedCall.ownerId, undefined);
  instance.ownerId = supervisor.id;
  inspectedCall.ownerId = supervisor.id;
  assert.equal(c.root.registry.instance(instanceId).ownerId, beforeOwner, 'inspection result is detached');
  assert.equal(c.root.registry.callRecord(call.callId).ownerId, c.root.id);
  assert.equal(supervisor.busy, true, 'read tools do not end the assigned turn');
  assert.equal(supervisor.submitted, false);

  await c.reject('Supervisor', 'pause_call', { callId: call.callId }, /ownership mismatch/i, { instanceId });
  await c.reject('Supervisor', 'cancel_call', { callId: call.callId }, /ownership mismatch/i, { instanceId });
  await c.reject('Supervisor', 'dispose_instance', { instanceId }, /ownership mismatch/i, { instanceId });
  const ownerRead = await c.invoke('Coordinator', 'inspect_call', { callId: call.callId });
  assert.equal(ownerRead.id, call.callId, 'normal Coordinator owner access is unchanged');
});

test('Supervisor self inspection rejects sibling instances/calls and previous calls on its own instance', async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const instanceId = await createTeam(c, 'self', entry);
  const siblingId = await createTeam(c, 'sibling', entry);
  const first = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'First work' });
  await c.invoke('Supervisor', 'submit_report', { outputs: { result: { summary: 'First complete' } }, summary: 'First complete' }, { instanceId });
  const current = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Current work' });
  const sibling = await c.invoke('Coordinator', 'call_module', { instanceId: siblingId, objective: 'Other work' });

  await c.reject('Supervisor', 'inspect_instance', { instanceId: siblingId }, /ownership mismatch/i, { instanceId });
  await c.reject('Supervisor', 'inspect_call', { callId: sibling.callId }, /ownership mismatch/i, { instanceId });
  await c.reject('Supervisor', 'inspect_call', { callId: first.callId }, /ownership mismatch/i, { instanceId });
  const own = await c.invoke('Supervisor', 'inspect_call', { callId: current.callId }, { instanceId, end: false });
  assert.equal(own.id, current.callId);
  assert.equal(c.root.registry.instance(instanceId).ownerId, c.root.id);
  assert.equal(c.root.registry.instance(siblingId).ownerId, c.root.id);
  for (const callId of [first.callId, current.callId, sibling.callId]) assert.equal(c.root.registry.callRecord(callId).ownerId, c.root.id);
});

test('Supervisor cannot read a call belonging to another instance by a mismatched assignment ID', async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const instanceId = await createTeam(c, 'self', entry);
  const siblingId = await createTeam(c, 'sibling', entry);
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Current work' });
  const sibling = await c.invoke('Coordinator', 'call_module', { instanceId: siblingId, objective: 'Other work' });
  const supervisor = c.member('Supervisor', instanceId);
  // Exercise the read-case boundary independently: even a mismatched call ID on
  // the assignment must not turn same-ID matching into cross-instance authority.
  const assignment = supervisor.assignment;
  supervisor.assignment = { ...assignment, callId: sibling.callId };
  try {
    await assert.rejects(c.runtime.executeTool(c.root, supervisor, 'inspect_call', { callId: sibling.callId }), /ownership mismatch/i);
  } finally { supervisor.assignment = assignment; }
});

test('work target must be an Agent seat and leaves the call assignment-free on rejection', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'positions-for-correction' });
  module.positions.analyst = module.positions.worker;
  delete module.positions.worker;
  module.positions.verifier = { role: 'Agent' };
  const entry = await c.library.put('modules', module);
  const instanceId = await createTeam(c, 'positions', entry);
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Choose actual position' });
  const supervisor = c.member('Supervisor', instanceId), provisioner = c.member('Provisioner', instanceId);
  const before = c.state();
  await c.reject('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: supervisor.id }, input: { steps: [{ objective: 'Analyze' }] } },
    /target\.agentId must name a Agent seat/, { instanceId });
  await c.reject('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'supervisor' } },
    /hire position must name a declared Agent position/, { instanceId });
  assert.deepEqual(c.state(), before);
  assert.equal(c.root.registry.callRecord(call.callId).assignments.length, 0);
});

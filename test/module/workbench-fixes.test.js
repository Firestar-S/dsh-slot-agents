import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { MODULE_ROLE_TOOLS } from '../../src/module/role-contracts.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

async function team(c, alias, configure) {
  const module = createSupervisedModuleSpec({ id: alias });
  if (configure) await configure(module);
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  return { instanceId: created.instanceId, entry };
}

test('promote_queued_call is Coordinator-only on the tool surface and at runtime', async t => {
  const c = await conversation(t);
  assert.ok(MODULE_ROLE_TOOLS.Coordinator.includes('promote_queued_call'));
  assert.equal(MODULE_ROLE_TOOLS.Supervisor.includes('promote_queued_call'), false);
  const parent = await team(c, 'promote-parent');
  const supervisor = c.member('Supervisor', parent.instanceId);
  assert.equal(supervisor.row.options.tools.some(tool => tool.name === 'promote_queued_call'), false);
  await assert.rejects(c.runtime.promote(c.root, supervisor, { callId: 'call-unknown' }), /Only the Coordinator/);
});

test('bind_peer refuses self-binding, reuses identical grants and requires settled instances', async t => {
  const c = await conversation(t);
  const a = await team(c, 'peer-a'), b = await team(c, 'peer-b');
  const aSupervisor = c.member('Supervisor', a.instanceId), bSupervisor = c.member('Supervisor', b.instanceId);
  await c.reject('Coordinator', 'bind_peer', { instanceId: a.instanceId, targetSessionId: aSupervisor.id, mode: 'observe' }, /another instance/);
  const first = await c.invoke('Coordinator', 'bind_peer', { instanceId: a.instanceId, targetSessionId: bSupervisor.id, mode: 'observe' });
  const again = await c.invoke('Coordinator', 'bind_peer', { instanceId: a.instanceId, targetSessionId: bSupervisor.id, mode: 'observe' });
  assert.equal(again.handle, first.handle);
  assert.equal(c.root.record.peerHandles.filter(handle => handle.active && handle.ownerInstanceId === a.instanceId).length, 1);
  const pending = await c.invoke('Coordinator', 'instantiate_module', { module: exact(a.entry), alias: 'peer-c' });
  await c.reject('Coordinator', 'bind_peer', { instanceId: pending.instanceId, targetSessionId: bSupervisor.id, mode: 'observe' }, /settled|provisioning/);
});

test('bind_peer caps active channels per instance', async t => {
  const c = await conversation(t);
  const a = await team(c, 'cap-a');
  const targets = [await team(c, 'cap-b'), await team(c, 'cap-c'), await team(c, 'cap-d')];
  const roles = ['Supervisor', 'Reviewer', 'Provisioner', 'Agent'];
  const sessions = targets.flatMap(target => roles.map(role => ({ instanceId: target.instanceId, sessionId: c.member(role, target.instanceId).id })));
  for (const session of sessions.slice(0, 8)) {
    await c.invoke('Coordinator', 'bind_peer', { instanceId: a.instanceId, targetSessionId: session.sessionId, mode: 'observe' });
  }
  await c.reject('Coordinator', 'bind_peer', { instanceId: a.instanceId, targetSessionId: sessions[8].sessionId, mode: 'observe' }, /limit 8/);
});

test('dispose stays blocked while provisioning is pending, then retires and releases the alias', async t => {
  const c = await conversation(t);
  const entry = await c.library.put('modules', createSupervisedModuleSpec({ id: 'dispose-team' }));
  const pending = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'pending-dispose' });
  await c.reject('Coordinator', 'dispose_instance', { instanceId: pending.instanceId }, /Settle/);
  await c.invoke('Provisioner', 'fulfill_provision');
  const disposed = await c.invoke('Coordinator', 'dispose_instance', { instanceId: pending.instanceId });
  assert.equal(disposed.status, 'retired');
  const recreated = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'pending-dispose' });
  assert.notEqual(recreated.instanceId, pending.instanceId);
});

test('a rejected child instantiation leaves a disposable instance and a reusable alias', async t => {
  const c = await conversation(t);
  const parent = await team(c, 'orphan-parent', module => { module.limits.delegateSupervisor = true; });
  const childEntry = await c.library.latest('modules', 'supervised-team');
  await c.invoke('Coordinator', 'call_module', { instanceId: parent.instanceId, objective: 'Delegate a child team' });
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(childEntry), alias: 'orphan-child' }, { instanceId: parent.instanceId });
  assert.equal(c.root.registry.instance(child.instanceId).status, 'creating');
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'Plan does not carry the task contract' }, { instanceId: parent.instanceId });
  const disposed = await c.invoke('Supervisor', 'dispose_instance', { instanceId: child.instanceId }, { instanceId: parent.instanceId, end: false });
  assert.equal(disposed.status, 'retired');
  const recreated = await c.invoke('Supervisor', 'instantiate_module', { module: exact(childEntry), alias: 'orphan-child' }, { instanceId: parent.instanceId, end: false });
  assert.notEqual(recreated.instanceId, child.instanceId);
  assert.equal(c.root.registry.instance(recreated.instanceId).status, 'creating');
});

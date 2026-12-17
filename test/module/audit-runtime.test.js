import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function team(c, alias = 'parent', configure) {
  const module = createSupervisedModuleSpec({ id: alias });
  if (configure) await configure(module);
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  return created.instanceId;
}
async function nested(c) {
  const parentId = await team(c, 'parent', module => { module.limits.delegateSupervisor = true; });
  const parent = await c.invoke('Coordinator', 'call_module', { instanceId: parentId, objective: 'Coordinate child' });
  const entry = await c.library.latest('modules', 'supervised-team');
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(entry), alias: 'child' }, { instanceId: parentId });
  return { parentId, parentCallId: parent.callId, childId: child.instanceId };
}

test('audit: invalid call resource references reject before registering calls or tasks', async t => {
  const c = await conversation(t);
  const instanceId = await team(c, 'document-call', module => {
    module.interface.inputs.doc = { type: 'document' };
    module.positions.supervisor.consumes = ['doc'];
  });
  const before = c.state();
  await c.reject('Coordinator', 'call_module', { instanceId, objective: 'Read missing resource', inputs: { doc: { id: 'missing', revision: 1, hash: '0'.repeat(64) } } }, /Unknown|missing|Invalid.*binding/i);
  assert.deepEqual(c.state(), before);
  assert.equal(c.root.registry.instance(instanceId).status, 'idle');
});

test('audit: rejecting a nested call releases its validating child call', async t => {
  const c = await conversation(t);
  const h = await nested(c);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: h.parentId });
  const childCall = await c.invoke('Supervisor', 'call_module', { instanceId: h.childId, objective: 'Child work' }, { instanceId: h.parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'Clarify requirements first' }, { instanceId: h.parentId });
  assert.equal(c.root.registry.callRecord(childCall.callId).status, 'failed');
  assert.equal(c.root.registry.instance(h.childId).status, 'idle');
  assert.equal(c.member('Supervisor', h.parentId).busy, true);
});

test('audit: nested creation retry remains independently reviewed and resumes its caller', async t => {
  const c = await conversation(t);
  const h = await nested(c);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.parentId });
  const createRole = c.adapter.createRole;
  c.adapter.createRole = async options => {
    if (options.role === 'Reviewer') throw new Error('injected child creation failure');
    return createRole(options);
  };
  await assert.rejects(c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: h.parentId, end: false }), /injected child/);
  await c.afterTurn('Provisioner', h.parentId);
  c.adapter.createRole = createRole;
  const supervisor = c.member('Supervisor', h.parentId);
  assert.equal(supervisor.busy, true, 'failed creation must wake the owning Supervisor');
  await c.invoke('Supervisor', 'retry_instantiation', { instanceId: h.childId }, { instanceId: h.parentId });
  assert.equal(c.member('Reviewer', h.parentId).busy, true, 'retry goes through parent Reviewer');
  assert.equal(c.member('Provisioner').busy, false, 'root Provisioner must not bypass parent governance');
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: h.parentId });
  assert.equal(c.root.registry.instance(h.childId).status, 'idle');
  assert.equal(c.member('Supervisor', h.parentId).busy, true);
  assert.equal(c.root.record.paused, false);
});

test('audit: parent cancellation revokes child calls and prevents late parent continuation', async t => {
  const c = await conversation(t);
  const h = await nested(c);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: h.parentId });
  const childCall = await c.invoke('Supervisor', 'call_module', { instanceId: h.childId, objective: 'Child work' }, { instanceId: h.parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.parentId });
  await c.invoke('Coordinator', 'cancel_call', { callId: h.parentCallId, reason: 'User stopped parent' });
  assert.ok(['cancel-requested', 'cancelled'].includes(c.root.registry.callRecord(childCall.callId).status));
  await c.afterTurn('Supervisor', h.childId);
  assert.equal(c.root.registry.callRecord(childCall.callId).status, 'cancelled');
  assert.equal(c.root.registry.callRecord(h.parentCallId).status, 'cancelled');
  assert.equal(c.root.record.paused, false);
});

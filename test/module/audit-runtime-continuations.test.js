import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function start(c, configure) {
  const module = createSupervisedModuleSpec({ id: 'audit-continuation' });
  module.limits.delegateSupervisor = true;
  if (configure) configure(module);
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Coordinate work' });
  return { instanceId: created.instanceId, callId: call.callId };
}

test('audit: failed Supervisor Clerk query returns a typed continuation to its owner', async t => {
  const c = await conversation(t), h = await start(c);
  const query = await c.invoke('Supervisor', 'query_clerk', { scope: 'modules', query: 'find team' }, { instanceId: h.instanceId });
  const clerk = [...c.runtime.members.values()].find(member => member.role === 'Clerk');
  await c.runtime.afterTurn(clerk, { data: { reason: { kind: 'completed' } } });
  await c.drain(c.runtime);
  await c.runtime.afterTurn(clerk, { data: { reason: { kind: 'completed' } } });
  await c.drain(c.runtime);
  assert.equal(c.root.record.queries.find(item => item.id === query.queryId).status, 'failed');
  const supervisor = c.member('Supervisor', h.instanceId);
  assert.equal(supervisor.busy, true);
  assert.equal(supervisor.row.messages.at(-1).inputs.clerkReport.status, 'incomplete');
  assert.equal(c.root.record.paused, false);
});

test('audit: final report cannot complete a parent while its child call is still running', async t => {
  const c = await conversation(t), h = await start(c);
  const childRef = exact(await c.library.latest('modules', 'supervised-team'));
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: childRef, alias: 'child' }, { instanceId: h.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: h.instanceId });
  await c.invoke('Supervisor', 'call_module', { instanceId: child.instanceId, objective: 'Still working' }, { instanceId: h.instanceId });
  // Keep this handoff pending to inspect the originating live turn. The runtime
  // must refuse a final report even if the model attempts it before ending.
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: h.instanceId });
  const owner = c.member('Supervisor', h.instanceId);
  // A separate clarification wakes the caller legitimately while child is live.
  const childSupervisor = c.member('Supervisor', child.instanceId);
  await c.invoke('Supervisor', 'submit_request', { reason: 'Need input' }, { instanceId: child.instanceId });
  assert.equal(owner.busy, true);
  await c.reject('Supervisor', 'submit_report', { outputs: {} }, /child|request|unsettled/i, { instanceId: h.instanceId });
  assert.equal(c.root.registry.callRecord(h.callId).status, 'running');
  assert.equal(childSupervisor.busy, false);
});

test('audit: invalid request response after cancellation leaves the request untouched', async t => {
  const c = await conversation(t), h = await start(c);
  const request = await c.invoke('Supervisor', 'submit_request', { reason: 'Clarify objective' }, { instanceId: h.instanceId });
  await c.invoke('Coordinator', 'cancel_call', { callId: h.callId });
  const record = c.root.record.requests.find(item => item.id === request.requestId);
  assert.equal(record.status, 'abandoned');
  await c.reject('Coordinator', 'resolve_request', { requestId: request.requestId, decision: 'continue' }, /not addressed|active|open|abandoned/i);
  assert.equal(record.status, 'abandoned');
  assert.equal(c.root.record.deliveries.some(item => item.callId === h.callId && item.state === 'queued'), false);
});

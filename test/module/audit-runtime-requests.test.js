import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

test('audit: a Clerk asking for clarification remains live until its query report', async t => {
  const c = await conversation(t);
  await c.invoke('Coordinator', 'query_clerk', { scope: 'modules', query: 'Which module?' });
  const clerk = [...c.runtime.members.values()].find(member => member.role === 'Clerk');
  const ref = name => ({ member: clerk, entry: clerk.row.options.tools.find(tool => tool.name === name) });
  const request = await c.invoke('Clerk', 'submit_request', { reason: 'Specify requested module' }, { toolRef: ref('submit_request') });
  assert.equal(c.runtime.members.has(clerk.id), true);
  assert.equal(clerk.row.disposed, false);
  await c.invoke('Coordinator', 'resolve_request', { requestId: request.requestId, decision: 'supervised-team' });
  assert.equal(clerk.busy, true);
  assert.equal(clerk.row.messages.at(-1).decision, 'supervised-team');
  await c.invoke('Clerk', 'submit_clerk_report', { status: 'incomplete', summary: 'No complete sources yet' }, { toolRef: ref('submit_clerk_report') });
  assert.equal(clerk.row.disposed, true);
});

test('audit: request response refuses a missing recipient before recording resolved', async t => {
  const c = await conversation(t);
  const module = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(module), alias: 'requester' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Need clarification' });
  const request = await c.invoke('Supervisor', 'submit_request', { reason: 'Clarify goal' }, { instanceId: created.instanceId });
  const pending = c.root.record.requests.find(item => item.id === request.requestId);
  const supervisor = c.member('Supervisor', created.instanceId);
  c.runtime.members.delete(supervisor.id);
  await c.reject('Coordinator', 'resolve_request', { requestId: request.requestId, decision: 'continue' }, /recipient|available|live/i);
  assert.equal(pending.status, 'open');
  c.runtime.members.set(supervisor.id, supervisor);
});

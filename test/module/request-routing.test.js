import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

test('a direct child request carries a resolve_request reminder to its parent Supervisor', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const parentModule = createSupervisedModuleSpec({ id: 'request-parent' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const childEntry = await c.library.latest('modules', 'supervised-team');
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'request-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: parent.instanceId, objective: 'Parent waits for a child request' });
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(childEntry), alias: 'request-child' }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parent.instanceId });
  await c.invoke('Supervisor', 'call_children', { calls: [{ instanceId: child.instanceId, objective: 'Ask the parent for a decision' }] }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  const request = await c.invoke('Supervisor', 'submit_request', { reason: 'Need a parent decision', type: 'clarification' }, { instanceId: child.instanceId });
  await c.runtime.kick(c.root); await c.drain(c.runtime);
  const parentSupervisor = c.member('Supervisor', parent.instanceId);
  const delivery = parentSupervisor.row.messages.filter(message => message?.inputs?.request?.requestId === request.requestId).at(-1);
  assert.ok(delivery, 'the parent receives the child request');
  assert.equal(delivery.requestReminder.requestId, request.requestId);
  assert.match(delivery.requestReminder.note, /resolve_request/);
  assert.match(delivery.requestReminder.note, /bind_peer/);

  // Simulate a parent that received but never answered: after the stall window
  // the request is re-delivered once with the same resolve_request reminder.
  const pending = c.root.record.requests.find(item => item.id === request.requestId);
  pending.createdAt = Date.now() - 10 * 60 * 1000;
  delete pending.remindedAt;
  for (const item of c.root.record.deliveries.filter(value => value.sessionId === parentSupervisor.id)) {
    if (['queued', 'sent', 'unconfirmed'].includes(item.state)) item.state = 'cancelled';
  }
  parentSupervisor.busy = false; parentSupervisor.assignment = null; parentSupervisor.deliveryId = null;
  c.root.record.userPaused = true;
  await c.runtime.tickAll();
  assert.equal(pending.reminderCount ?? 0, 0);
  c.root.record.userPaused = false;
  // Use only the production watchdog entry; overlapping timers share the tick.
  const [[tick]] = await Promise.all([c.runtime.tickAll(), c.runtime.tickAll()]);
  assert.equal(tick.overdueRequests.length, 1);
  await c.runtime.tickAll();
  const reminders = parentSupervisor.row.messages.filter(message => message?.inputs?.request?.requestId === request.requestId);
  assert.equal(reminders.length, 2);
  assert.equal(pending.reminderCount, 1);
  assert.match(reminders.at(-1).requestReminder.note, /resolve_request/);
});

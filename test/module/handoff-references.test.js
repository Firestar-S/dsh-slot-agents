import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

/** A parent team whose only child call is already settled and accepted. */
async function parentWithSettledChild(c) {
  const parentModule = createSupervisedModuleSpec({ id: 'ref-parent' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const leaf = await c.library.latest('modules', 'inspector');
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'ref-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const parentId = parent.instanceId;
  const parentCall = await c.invoke('Coordinator', 'call_module', { instanceId: parentId, objective: 'audit alpha' });
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(leaf), alias: 'alpha' }, { instanceId: parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parentId });
  const launched = await c.invoke('Supervisor', 'call_children', {
    calls: [{ instanceId: child.instanceId, objective: 'inspect alpha', inputs: { scope: 'workspace' } }],
  }, { instanceId: parentId });
  const childId = launched.calls[0].callId;
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  const childCall = c.root.registry.callRecord(childId);
  assert.equal(childCall.status, 'running');
  // Settle the child through the registry exactly as a finished leaf call would.
  c.root.registry.complete(childId, { outputs: { findings: ['SSRF in handler.js:5'] }, evidence: ['handler.js:5'], summary: 'alpha audit done' });
  c.root.registry.accept(childId, childCall.ownerId, 'accept');
  await c.runtime.save(c.root);
  const supervisor = c.member('Supervisor', parentId);
  // Wake the Supervisor so it owns an active assignment for the next handoff.
  const parentRecord = c.root.registry.callRecord(parentCall.callId);
  const task = c.root.ledger.getTask(parentRecord.taskId);
  c.runtime.enqueue(c.root, supervisor, { purpose: 'call', callId: parentRecord.id, instanceId: parentId, taskId: task.id, revision: task.revision, hash: task.hash },
    { objective: 'continue the audit', inputs: {} });
  await c.runtime.kick(c.root); await c.drain(c.runtime);
  return { parentId, parentCall, childId, supervisor };
}

test('a work plan can attach settled child results by reference instead of inlining them', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, childId } = await parentWithSettledChild(c);
  const worker = c.member('Agent', parentId);
  const plan = await c.invoke('Supervisor', 'submit_plan', {
    operation: 'work',
    target: { agentId: worker.id },
    input: { steps: ['merge the findings and rank them'], childCallIds: [childId] },
  }, { instanceId: parentId });
  assert.equal(plan.status, 'awaiting-review');
  const order = c.root.ledger.getTask(plan.taskId).definition.context;
  assert.equal(order.data.childResults.length, 1);
  assert.equal(order.data.childResults[0].callId, childId);
  assert.equal(order.data.childResults[0].summary, 'alpha audit done');
  assert.deepEqual(order.data.childResults[0].outputs.findings, ['SSRF in handler.js:5']);
  assert.equal(order.data.childCallIds, undefined, 'the raw reference field is not forwarded');
});

test('a reference to an unsettled or foreign call is rejected before dispatch', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, parentCall } = await parentWithSettledChild(c);
  const worker = c.member('Agent', parentId);
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', {
    operation: 'work',
    target: { agentId: worker.id },
    input: { steps: ['merge'], childCallIds: [parentCall.callId] },
  }, { instanceId: parentId }), /direct child calls/);
});

test('the root Coordinator can read a settled descendant result for salvage', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { childId } = await parentWithSettledChild(c);
  const view = await c.invoke('Coordinator', 'inspect_call', { callId: childId });
  assert.equal(view.status, 'succeeded');
  assert.equal(view.result.summary, 'alpha audit done');
  assert.deepEqual(view.result.outputs.findings, ['SSRF in handler.js:5']);
});

test('a call whose only children are settled retries as report-ready after invalid JSON', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { supervisor } = await parentWithSettledChild(c);
  // The incident shape: accept_output already ran, then the plan JSON broke.
  supervisor.turnToolNames = ['accept_output'];
  const malformed = { data: { reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages stream: tool input is invalid JSON' } } } };
  await c.runtime.afterTurn(supervisor, malformed); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'the root stays live after the incident turn');
  assert.equal(c.root.record.retries.at(-1).mode, 'report-submission');
  assert.equal(supervisor.submissionTools.has('accept_output'), false);
  assert.equal(supervisor.submissionTools.has('submit_plan'), true, 'more work can still be planned');
  const retry = c.root.record.deliveries.filter(delivery => delivery.sessionId === supervisor.id && delivery.state === 'sent').at(-1);
  assert.match(retry.reminder, /report-ready/);
  assert.match(retry.reminder, /submit_plan/);
  assert.match(retry.reminder, /disabled business tools/);
});

test('a report carries settled child results so the caller can deliver them', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { parentId, parentCall, childId } = await parentWithSettledChild(c);
  await assert.rejects(c.invoke('Supervisor', 'submit_report', {
    outputs: {},
    summary: 'done',
    childCallIds: [parentCall.callId],
  }, { instanceId: parentId }), /direct child calls/);
  const report = await c.invoke('Supervisor', 'submit_report', {
    outputs: {},
    summary: 'done',
  }, { instanceId: parentId });
  assert.equal(report.status, 'verifying');
  const view = await c.invoke('Coordinator', 'inspect_call', { callId: parentCall.callId });
  assert.equal(view.result.attachments.length, 1, 'the child audit travels with the parent report');
  assert.equal(view.result.attachments[0].callId, childId);
  assert.deepEqual(view.result.attachments[0].outputs.findings, ['SSRF in handler.js:5']);
  // The post-stage Reviewer receives the same child results, so it can detect a
  // report that indexes a deliverable it never included.
  const review = c.root.record.deliveries.find(delivery => delivery.assignment?.operation === 'report' && delivery.assignment?.callId === parentCall.callId);
  assert.equal(review.payload.inputs.definition.context.childCallResults[0].callId, childId);
});

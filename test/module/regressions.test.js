import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

async function parentWithLiveChild(c, name) {
  const parentModule = createSupervisedModuleSpec({ id: `${name}-module` });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: name });
  await c.invoke('Provisioner', 'fulfill_provision');
  const parentCall = await c.invoke('Coordinator', 'call_module', { instanceId: parent.instanceId, objective: 'Run one child' });
  const inspector = await c.library.latest('modules', 'inspector');
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: exact(inspector), alias: `${name}-child` }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parent.instanceId });
  const launched = await c.invoke('Supervisor', 'call_children', {
    calls: [{ instanceId: child.instanceId, objective: 'Inspect the workspace', inputs: { scope: 'workspace' } }],
  }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  return { parent, parentCall, child, childCallId: launched.calls[0].callId };
}

test('a leaf entry Agent can use its declared read-only native tools', async t => {
  const c = await conversation(t);
  const inspector = await c.library.latest('modules', 'inspector');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(inspector), alias: 'leaf' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Inspect the workspace', inputs: { scope: 'workspace' } });
  const agent = c.member('Agent', created.instanceId);
  assert.equal(agent.assignment.purpose, 'call');
  const exec = { agent: agent.row.agent, name: 'read', signal: new AbortController().signal };
  assert.equal(c.runtime.authorized(c.root, agent, 'read', exec), true);
  assert.equal(agent.row.options.canExecute('read', exec), true);
  assert.equal(c.runtime.authorized(c.root, agent, 'write', exec), false);

  const result = await c.invoke('Agent', 'submit_result', { outputs: { findings: ['observed'] }, summary: 'done' }, { instanceId: created.instanceId });
  assert.equal(result.callId, call.callId);
  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('a blocked leaf child call becomes terminal failed and its parent can report', async t => {
  const c = await conversation(t);
  const { parent, parentCall, child, childCallId } = await parentWithLiveChild(c, 'blocked-parent');
  const divergence = { observed: 'host denied read', expected: 'read allowed', impact: 'cannot inspect', proposedAdjustment: 'none', evidenceRefs: ['test:host-denied-read'] };
  const result = await c.invoke('Agent', 'submit_result', {
    status: 'blocked', outputs: { findings: [] }, divergence, summary: 'blocked',
  }, { instanceId: child.instanceId });

  assert.equal(result.callStatus, 'failed');
  const childCall = c.root.registry.callRecord(childCallId);
  assert.equal(childCall.status, 'failed');
  assert.equal(childCall.result, undefined, 'a failed call carries divergence, not result outputs');
  assert.equal(childCall.divergences[0].observed, 'host denied read');
  const supervisor = c.member('Supervisor', parent.instanceId);
  assert.ok(supervisor.row.messages.some(message => message?.inputs?.childBlocked?.status === 'failed'),
    'the parent receives a terminal childBlocked notice');

  await c.invoke('Supervisor', 'submit_report', {
    outputs: {}, summary: 'child failed',
    deviations: [{ detail: 'child blocked', type: 'capability_block' }],
  }, { instanceId: parent.instanceId });
  assert.equal(c.root.registry.callRecord(parentCall.callId).status, 'succeeded');
});

test('a parent waiting on a live child call is not stall-paused', async t => {
  const c = await conversation(t);
  const { parentCall } = await parentWithLiveChild(c, 'waiting-parent');
  const record = c.root.registry.callRecord(parentCall.callId);
  const monitor = c.root.monitor.monitors.get(record.ownerId);
  const state = monitor.listTasks().find(item => item.taskId === record.id);
  state.lastEvaluatedAt = Date.now() - 10 * 60 * 1000;

  await c.runtime.tick(c.root.id);
  assert.equal(record.status, 'running', 'the parent remains live while its child owns the activity');
});

test('resume_call refreshes the stall monitor instead of pausing again', async t => {
  const c = await conversation(t);
  const team = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(team), alias: 'resume-team' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Resume test' });
  await c.invoke('Coordinator', 'pause_call', { callId: call.callId });

  const record = c.root.registry.callRecord(call.callId);
  const monitor = c.root.monitor.monitors.get(record.ownerId);
  const state = monitor.listTasks().find(item => item.taskId === record.id);
  const stale = Date.now() - 10 * 60 * 1000;
  state.lastEvaluatedAt = stale;

  const resumed = await c.invoke('Coordinator', 'resume_call', { callId: call.callId });
  assert.equal(Object.hasOwn(resumed, 'stall'), false, 'resume must not return explicit undefined fields');
  assert.equal(Object.hasOwn(resumed, 'stallAdvisedAt'), false, 'resume must not return explicit undefined fields');
  assert.equal(Object.hasOwn(resumed, 'prePauseStatus'), false, 'resume must not return explicit undefined fields');
  const view = c.root.monitor.inspect([record], [c.root.registry.instance(record.instanceId)], Date.now())
    .find(item => item.callId === record.id);
  assert.equal(view.stall, false);
  assert.ok(view.lastObservedAt > stale);
});

test('two provision rounds expose distinct task ids and route requests to the Supervisor', async t => {
  const c = await conversation(t);
  const parentModule = createSupervisedModuleSpec({ id: 'provision-parent-module' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'provision-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: parent.instanceId, objective: 'Create two children' });
  const inspector = await c.library.latest('modules', 'inspector');

  await c.invoke('Supervisor', 'instantiate_module', { module: exact(inspector), alias: 'child-a' }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  const first = await c.invoke('Provisioner', 'inspect_assignment', {}, { instanceId: parent.instanceId, end: false });
  assert.equal(first.assignment.purpose, 'provision');
  assert.equal(typeof first.assignment.taskId, 'string');
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parent.instanceId });

  const secondInstance = await c.invoke('Supervisor', 'instantiate_module', { module: exact(inspector), alias: 'child-b' }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  const second = await c.invoke('Provisioner', 'inspect_assignment', {}, { instanceId: parent.instanceId, end: false });
  assert.equal(typeof second.assignment.taskId, 'string');
  assert.notEqual(second.assignment.taskId, first.assignment.taskId,
    'the second legitimate provision is distinguishable from a replay');

  const request = await c.invoke('Provisioner', 'submit_request', { reason: 'Confirm the second provision authority' }, { instanceId: parent.instanceId });
  const record = c.root.record.requests.find(item => item.id === request.requestId);
  assert.equal(record.to, c.member('Supervisor', parent.instanceId).id);
  assert.notEqual(record.to, c.root.id);
  await c.reject('Coordinator', 'resolve_request', { requestId: request.requestId, decision: 'approve' }, /not addressed/i);

  await c.invoke('Supervisor', 'resolve_request', { requestId: request.requestId, decision: 'approve', note: 'distinct provision approved' }, { instanceId: parent.instanceId });
  await c.runtime.kick(c.root);
  await c.drain(c.runtime);
  const fulfilled = await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parent.instanceId });
  assert.equal(fulfilled.instanceId, secondInstance.instanceId);
  assert.equal(c.root.registry.instance(secondInstance.instanceId).status, 'idle');
});

test('call_module rejects an invented exact module reference before creating a call', async t => {
  const c = await conversation(t);
  const team = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(team), alias: 'preflight' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const bogusHash = 'b'.repeat(64);

  await c.reject('Coordinator', 'call_module', {
    instanceId: created.instanceId,
    objective: `Use {id=inspector, revision=2, hash=${bogusHash}}`,
  }, /unresolved exact package reference/i);
  assert.equal(c.root.record.moduleCalls.filter(call => call.instanceId === created.instanceId).length, 0);

  const inspector = await c.library.latest('modules', 'inspector');
  const valid = await c.invoke('Coordinator', 'call_module', {
    instanceId: created.instanceId,
    objective: `Use {id=inspector, revision=${inspector.revision}, hash=${inspector.hash}}`,
  });
  assert.equal(valid.status, 'running');
});

test('promotion blocks a duplicate call dispatch before the new call starts', async t => {
  const c = await conversation(t);
  const entry = await c.library.put('modules', createSupervisedModuleSpec({ id: 'promotion-guard-module' }));
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'promotion-guard' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'First' });
  const queued = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Second' });
  const promoted = await c.invoke('Coordinator', 'promote_queued_call', { callId: queued.callId, reason: 'test promotion guard' });
  const target = c.root.registry.instance(promoted.instanceId);
  target.pendingCall ??= { oldCallId: queued.callId, taskIds: [], objective: 'Second', inputs: {}, constraints: [], acceptance: [], createdAt: Date.now() };

  await c.reject('Coordinator', 'call_module', {
    instanceId: promoted.instanceId,
    objective: 'duplicate dispatch',
  }, /Promotion is already starting/);
});

test('promotion can carry a corrected objective and acceptance', async t => {
  const c = await conversation(t);
  const team = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(team), alias: 'promote-content' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'First' });
  const queued = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Second' });
  const promoted = await c.invoke('Coordinator', 'promote_queued_call', {
    callId: queued.callId, reason: 'carry corrected content', objective: 'Corrected objective', acceptance: ['Corrected acceptance'],
  });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.runtime.kick(c.root);
  await c.drain(c.runtime);
  const oldCall = c.root.registry.callRecord(queued.callId);
  const newCall = c.root.registry.callRecord(oldCall.promotion.callId);
  assert.equal(newCall.instanceId, promoted.instanceId);
  assert.equal(newCall.objective, 'Corrected objective');
  assert.deepEqual(newCall.acceptanceCriteria, ['Corrected acceptance']);
});


test('instantiate reports a call-bound input as a call-time value, not a reference', async t => {
  const c = await conversation(t);
  const inspector = await c.library.latest('modules', 'inspector');
  await c.reject('Coordinator', 'instantiate_module', {
    module: exact(inspector), alias: 'bad-binding', bindings: { scope: 'workspace' },
  }, /call-bound input.*pass it when calling/i);
});

test('maxAgents is scoped to the current group, not recursively summed', async t => {
  const c = await conversation(t);
  const parentModule = createSupervisedModuleSpec({ id: 'level-parent-module' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 8 };
  const parentEntry = await c.library.put('modules', parentModule);
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'level-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: parent.instanceId, objective: 'Create one wide child team' });

  const wide = createSupervisedModuleSpec({ id: 'wide-child-module' });
  wide.limits = { ...(wide.limits ?? {}), maxSubordinates: 16, maxAgents: 16 };
  for (let i = 2; i <= 16; i++) wide.positions[`worker-${i}`] = { role: 'Agent', tools: { allow: [], deny: [] } };
  const wideEntry = await c.library.put('modules', wide);
  await c.invoke('Supervisor', 'instantiate_module', { module: exact(wideEntry), alias: 'wide-child' }, { instanceId: parent.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parent.instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parent.instanceId });

  const child = c.root.record.moduleInstances.find(instance => instance.alias === 'wide-child');
  assert.equal(c.runtime.instanceSessions(c.root, child.id).filter(member => member.role === 'Agent').length, 16);
  assert.equal(c.root.record.sessions.filter(session => session.role === 'Agent').length, 17,
    'the parent worker plus the child sixteen exceed the old recursive root cap but each level is within its own maxAgents');
});

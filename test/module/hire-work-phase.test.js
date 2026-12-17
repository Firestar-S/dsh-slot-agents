import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

test('hire returns an agentId, then work dispatches to that exact seat', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'hire-phase' });
  module.limits = { ...module.limits, maxSubordinates: 2 };
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'hire' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Hire then work' });
  const supervisor = c.member('Supervisor', instanceId), provisioner = c.member('Provisioner', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', reason: 'fresh worker' } }, { instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const hire = supervisor.row.messages.at(-1).inputs.hireResult;
  assert.ok(hire?.agentId, 'the Supervisor receives the new agentId');
  assert.ok(supervisor.row.messages.at(-1).roster.agentSeats.some(seat => seat.agentId === hire.agentId), 'hireResult carries the refreshed roster');
  const worker = c.runtime.members.get(hire.agentId);
  assert.ok(worker && !worker.busy, 'the new seat is idle before work');
  assert.equal(c.root.registry.callRecord(call.callId).assignments[0].operation, 'hire');

  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Do the work' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.ok(worker.busy, 'work dispatches to the hired seat');
  const submit = worker.row.options.tools.find(tool => tool.name === 'submit_result');
  await c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'work done' }, { instanceId, toolRef: { member: worker, entry: submit } });
  const workNotice = supervisor.row.messages.at(-1);
  assert.equal(workNotice.roster.agentSeats.find(seat => seat.agentId === worker.id)?.busy, false, 'the roster is computed when the workResult delivery is sent');
  const workId = workNotice.inputs.workId;
  assert.ok(workId);
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  await c.invoke('Supervisor', 'submit_report', { outputs: {}, summary: 'reported' }, { instanceId });
  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded');
  assert.equal(c.root.record.paused, false);
});

test('Agent seats carry position default names and hire can set a per-seat displayName', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'named-seats' });
  module.positions.worker.displayName = '搬运工';
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'named' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const initial = c.runtime.instanceSessions(c.root, instanceId).find(member => member.role === 'Agent');
  assert.equal(initial.displayName, '搬运工');
  assert.equal(c.runtime.status('root').sessions.find(session => session.id === initial.id)?.displayName, '搬运工');
  assert.equal(c.runtime.supervisorRoster(c.root, instanceId).agentSeats.find(seat => seat.agentId === initial.id)?.displayName, '搬运工');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Hire named agents' });
  assert.ok(call.callId);
  const supervisor = c.member('Supervisor', instanceId), provisioner = c.member('Provisioner', instanceId);
  await c.reject('Supervisor', 'submit_plan', {
    operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', displayName: 'bad\nname' },
  }, /control characters/, { instanceId });
  await c.invoke('Supervisor', 'submit_plan', {
    operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', displayName: '  porter-2  ' },
  }, { instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const hire = supervisor.row.messages.at(-1).inputs.hireResult;
  assert.equal(hire.displayName, 'porter-2');
  const hired = c.runtime.members.get(hire.agentId);
  assert.equal(hired.displayName, 'porter-2');
  assert.equal(c.runtime.supervisorRoster(c.root, instanceId).agentSeats.find(seat => seat.agentId === hire.agentId)?.displayName, 'porter-2');
  c.runtime.renameMember(c.root, hired.id, ' renamed-by-human ');
  assert.equal(hired.displayName, 'renamed-by-human');
  assert.equal(c.root.record.sessions.find(session => session.id === hired.id)?.displayName, 'renamed-by-human');
  c.runtime.renameMember(c.root, hired.id, '');
  assert.equal(hired.displayName, undefined);
  assert.equal(c.root.record.sessions.find(session => session.id === hired.id)?.displayName, undefined);
});

test('rejecting a hire assignment leaves no orphaned Agent seat', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'strict-hire' });
  module.limits = { ...module.limits, reviewPolicy: 'strict' };
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'reject-hire' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Plan then reject' });
  const provisioner = c.member('Provisioner', instanceId);
  const before = c.runtime.instanceSessions(c.root, instanceId).filter(member => member.role === 'Agent').length;
  const plan = await c.invoke('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', reason: 'rejected hire' } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'not needed' }, { instanceId });
  const task = c.root.ledger.getTask(plan.taskId);
  assert.equal(task.status, 'rejected');
  assert.equal(c.runtime.instanceSessions(c.root, instanceId).filter(member => member.role === 'Agent').length, before);
  assert.equal(c.root.record.paused, false);
});

test('operation=work targets an exact idle Agent seat', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ tools: { allow: ['read', 'glob', 'grep'], deny: ['write', 'edit', 'bash'] } });
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'target-seat' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Analyze logs' });
  const worker = c.member('Agent', instanceId);
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: {} }, { instanceId }), /work assignment requires input\.steps/);
  const plan = await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Analyze logs' }] } }, { instanceId });
  assert.equal(plan.status, 'awaiting-review');
  assert.equal(c.root.registry.callRecord(call.callId).assignments.find(item => item.operation === 'work').workerId, worker.id);
  assert.equal(c.root.registry.callRecord(call.callId).assignments[0].operation, 'work');
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(worker.busy, true, 'the exact target seat receives the reviewed work');
  assert.equal(c.runtime.instanceSessions(c.root, instanceId).filter(member => member.role === 'Agent').length, 1);
});

test('operation=hire creates a normal Agent seat, then work targets it by agentId', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ tools: { allow: ['read', 'glob', 'grep'], deny: ['write', 'edit', 'bash'] } });
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'fresh-target' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Use a fresh context' });
  const original = c.member('Agent', instanceId), provisioner = c.member('Provisioner', instanceId);
  const hire = await c.invoke('Supervisor', 'submit_plan', {
    operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', reason: 'fresh context' },
  }, { instanceId });
  assert.equal(hire.status, 'approved');
  assert.equal(c.root.registry.callRecord(call.callId).assignments[0].operation, 'hire');
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const hireResult = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.hireResult;
  assert.ok(hireResult?.agentId);
  assert.ok(c.member('Supervisor', instanceId).row.messages.at(-1).roster.agentSeats.some(seat => seat.agentId === hireResult.agentId), 'hireResult roster includes the new seat');
  const agent2 = c.runtime.members.get(hireResult.agentId);
  assert.ok(agent2);
  assert.notEqual(agent2.id, original.id);

  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: agent2.id }, input: { steps: [{ objective: 'Analyze logs' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(agent2.busy, true);
  assert.equal(original.busy, false);
});

test('operation=release retires an idle Agent through the Provisioner assignment', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ tools: { allow: ['read', 'glob', 'grep'], deny: ['write', 'edit', 'bash'] } });
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'release-seat' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Release an idle specialist' });
  const worker = c.member('Agent', instanceId), provisioner = c.member('Provisioner', instanceId);
  const result = await c.invoke('Supervisor', 'submit_plan', {
    operation: 'release', target: { agentId: provisioner.id }, input: { subjectAgentId: worker.id, reason: 'specialist work finished' },
  }, { instanceId });
  assert.equal(result.status, 'approved');
  assert.equal(c.root.registry.callRecord(call.callId).assignments[0].operation, 'release');
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  assert.equal(c.runtime.members.has(worker.id), false);
  const releaseNotice = c.member('Supervisor', instanceId).row.messages.at(-1);
  assert.deepEqual(releaseNotice.roster.agentSeats.map(seat => seat.agentId), [], 'releaseResult roster no longer lists the retired seat');
  const instance = c.root.registry.instance(instanceId);
  assert.equal(instance.retiredSeats.length, 1);
  assert.equal(instance.retiredSeats[0].id, worker.id);
  assert.equal(c.root.record.sessions.some(session => session.id === worker.id), false);
});

test('submit_plan operation is a closed registry and rejects role confusion', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ tools: { allow: ['read', 'glob', 'grep'], deny: ['write', 'edit', 'bash'] } });
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'operation-guard' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Validate operation boundaries' });
  const worker = c.member('Agent', instanceId), provisioner = c.member('Provisioner', instanceId);
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', { operation: 'delete', target: { agentId: worker.id }, input: {} }, { instanceId }), /schema enum mismatch|Unknown assignment operation/);
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: provisioner.id }, input: { steps: [{ objective: 'x' }] } }, { instanceId }), /Agent seat/);
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: worker.id }, input: { position: 'worker' } }, { instanceId }), /Provisioner seat/);
});

test('one call can hold multiple sequential work assignments', async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ tools: { allow: ['read', 'glob', 'grep'], deny: ['write', 'edit', 'bash'] } });
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'multi-work' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Two work assignments' });
  const agent1 = c.member('Agent', instanceId), provisioner = c.member('Provisioner', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', reason: 'second seat' } }, { instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const hire = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.hireResult;
  const agent2 = c.runtime.members.get(hire.agentId);

  for (const [agent, text] of [[agent1, 'first'], [agent2, 'second']]) {
    await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: agent.id }, input: { steps: [{ objective: text }] } }, { instanceId });
    await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
    const submit = agent.row.options.tools.find(tool => tool.name === 'submit_result');
    await c.invoke('Agent', 'submit_result', { outputs: {}, summary: text }, { instanceId, toolRef: { member: agent, entry: submit } });
    const workId = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workId;
    await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  }
  const works = c.root.registry.callRecord(call.callId).assignments.filter(item => item.operation === 'work');
  assert.equal(works.length, 2);
  assert.ok(works.every(item => item.status === 'accepted'));
  await c.invoke('Supervisor', 'submit_report', { outputs: {}, summary: 'all work accepted' }, { instanceId });
  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded');
});

test('only one work assignment may be active in a call', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'single-active' });
  module.limits = { ...module.limits, maxSubordinates: 2 };
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'single-active' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Keep one work active' });
  const worker = c.member('Agent', instanceId), provisioner = c.member('Provisioner', instanceId);

  // Hire the second seat before the first work starts, so both seats are idle
  // and the only reason the second plan fails is the one-active-work rule.
  await c.invoke('Supervisor', 'submit_plan', { operation: 'hire', target: { agentId: provisioner.id }, input: { position: 'worker', reason: 'second seat' } }, { instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const secondSeat = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.hireResult.agentId;

  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'first' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(worker.busy, true);

  // A worker request gives the Supervisor a natural turn while the first work is
  // still active; the second work plan must be refused before any task exists.
  await c.invoke('Agent', 'submit_request', { type: 'clarification', reason: 'Need direction' }, { instanceId });
  const tasksBefore = c.root.ledger.listTasks().length;
  await assert.rejects(c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: secondSeat }, input: { steps: [{ objective: 'second' }] } }, { instanceId }),
    /already planned or active/);
  assert.equal(c.root.ledger.listTasks().length, tasksBefore, 'the rejected plan creates no work task');
});

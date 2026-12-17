import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

/** A supervised instance with a live call and one hired Agent seat. */
async function team(c, alias) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'merge then brief' });
  const instanceId = created.instanceId;
  return { instanceId, callId: call.callId, agentId: c.member('Agent', instanceId).id };
}

const workOf = (c, callId) => c.root.registry.callRecord(callId).assignments.filter(item => item.operation === 'work');

/** Drive one round up to, but not past, the executor's terminal handoff. */
async function planApproveAndRun(c, { instanceId, agentId }, objective) {
  await c.invoke('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId }, input: { steps: [{ objective }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const worker = c.runtime.members.get(agentId);
  await c.invoke('Agent', 'submit_result', { outputs: { result: { text: objective } }, summary: objective },
    { toolRef: { member: worker, entry: worker.row.options.tools.find(tool => tool.name === 'submit_result') } });
  return workOf(c, c.root.record.moduleCalls.find(call => call.instanceId === instanceId).id).at(-1).taskId;
}

test('a settled-but-unaccepted result holds the serial slot on the dispatch path', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'gate-holds');
  const held = await planApproveAndRun(c, scope, 'merge the two lists');

  // This is the window the old rule missed: the Agent handed off, so the seat released
  // itself and no longer looks busy, while openWorkAssignment still reports the round as
  // in flight. Without the gate a second analyst could be planned right here.
  const worker = c.runtime.members.get(scope.agentId);
  assert.equal(worker.busy, false, 'the seat has released itself after submit_result');
  assert.equal(workOf(c, scope.callId).at(-1).status, 'awaiting-work');

  await c.reject('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId: scope.agentId }, input: { steps: [{ objective: 'write the final briefing' }] } },
    /awaits acceptance; accept_work it, or pass input.replacingTaskId/, { instanceId: scope.instanceId });
  assert.equal(c.root.record.paused, false, 'the gate denies one plan; it never freezes the root');
  assert.equal(workOf(c, scope.callId).at(-1).taskId, held, 'the pending result is untouched by the denial');
});

test('accepting the previous result releases the gate for the next sequential analyst', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'gate-pass');
  const held = await planApproveAndRun(c, scope, 'merge the two lists');

  await c.invoke('Supervisor', 'accept_work', { taskId: held, decision: 'accept' }, { instanceId: scope.instanceId });
  assert.equal(workOf(c, scope.callId).find(item => item.taskId === held).status, 'accepted');

  const next = await c.invoke('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId: scope.agentId }, input: { steps: [{ objective: 'write the final briefing' }] } },
    { instanceId: scope.instanceId });
  assert.equal(next.status, 'awaiting-review', 'the confirmed pipeline proceeds');
});

test('replacingTaskId discards a pending result instead of deadlocking the call', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'gate-hatch');
  const held = await planApproveAndRun(c, scope, 'merge with wrong inputs');

  // A Supervisor who decides the pending result is unusable must be able to move on even
  // though it never accepted it; otherwise the gate trades a loose rule for a stuck call.
  const replaced = await c.invoke('Supervisor', 'submit_plan',
    { operation: 'work', target: { agentId: scope.agentId }, input: { steps: [{ objective: 'redo the merge' }], replacingTaskId: held } },
    { instanceId: scope.instanceId });
  assert.equal(replaced.status, 'awaiting-review');
  const fresh = workOf(c, scope.callId).at(-1);
  assert.equal(fresh.replacingTaskId, held, 'the replacement records what it discarded');
  assert.notEqual(fresh.taskId, held);
});

test('the gate does not block hiring a second seat', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'gate-hire');
  await planApproveAndRun(c, scope, 'first round');

  // Only the next *work* round is gated. A hire is staffing, not downstream execution of
  // unconfirmed output, so it must stay available while a result awaits acceptance.
  const hired = await c.invoke('Supervisor', 'submit_plan',
    { operation: 'hire', target: { agentId: c.member('Provisioner', scope.instanceId).id }, input: { position: 'worker', reason: 'need a second analyst' } },
    { instanceId: scope.instanceId });
  // A deterministic hire may clear policy approval immediately; either way it is admitted.
  assert.ok(['awaiting-review', 'approved'].includes(hired.status), `hire must not be gated, got ${hired.status}`);
});

test('reporting keeps its own independent acceptance requirement', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const scope = await team(c, 'gate-report');
  await planApproveAndRun(c, scope, 'first round');

  // submit_report has always required every result to be accepted. The new dispatch gate
  // must not become the only thing enforcing that, nor weaken this existing rule.
  await assert.rejects(
    c.invoke('Supervisor', 'submit_report', { outputs: { result: { done: true } }, summary: 'premature' },
      { instanceId: scope.instanceId, end: false }),
    /every work result is accepted/);
});

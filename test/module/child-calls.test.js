import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

async function childInstance(c, parentId, alias, childRef) {
  const created = await c.invoke('Supervisor', 'instantiate_module', { module: childRef, alias }, { instanceId: parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parentId });
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
  return created.instanceId;
}

test('the immediate parent Supervisor can launch parallel child calls; rejected children notify only that parent', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const parentModule = createSupervisedModuleSpec({ id: 'parallel-parent' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const childModule = await c.library.latest('modules', 'supervised-team');
  const childRef = exact(childModule);

  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'parallel-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const parentId = parent.instanceId;
  const parentCall = await c.invoke('Coordinator', 'call_module', { instanceId: parentId, objective: 'Fan out two children' });
  const supervisor = c.member('Supervisor', parentId);
  assert.ok(supervisor.row.options.tools.some(tool => tool.name === 'call_children'));
  assert.equal(c.root.coordinator.row.options.tools.some(tool => tool.name === 'call_children'), false, 'the Coordinator cannot launch child calls directly');

  const firstId = await childInstance(c, parentId, 'child-a', childRef);
  const secondId = await childInstance(c, parentId, 'child-b', childRef);

  await assert.rejects(c.invoke('Supervisor', 'call_children', {
    calls: [{ instanceId: firstId, objective: 'Valid' }, { instanceId: 'missing-instance', objective: 'Invalid' }],
  }, { instanceId: parentId }), /Unknown module instance/);
  assert.equal(c.root.record.moduleCalls.filter(call => call.parentCallId === parentCall.callId).length, 0, 'an invalid batch creates no partial child call');

  const launched = await c.invoke('Supervisor', 'call_children', {
    calls: [
      { instanceId: firstId, objective: 'First child' },
      { instanceId: secondId, objective: 'Second child' },
    ],
  }, { instanceId: parentId });
  assert.equal(launched.status, 'launched');
  assert.equal(launched.calls.length, 2);
  const childCalls = launched.calls.map(call => c.root.registry.callRecord(call.callId));
  assert.deepEqual(childCalls.map(call => call.status), ['validating', 'validating']);
  assert.ok(childCalls.every(call => call.parentCallId === parentCall.callId));

  // A Coordinator cannot call an instance owned by this Supervisor, even though
  // it owns the parent task. The ownership check is the immediate-parent rule.
  await assert.rejects(c.invoke('Coordinator', 'call_module', { instanceId: firstId, objective: 'Bypass the parent' }), /ownership mismatch/);

  // Rejecting the first child must inform this Supervisor only, not the Coordinator.
  await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'First child is not needed' }, { instanceId: parentId });
  assert.equal(c.root.registry.callRecord(childCalls[0].id).status, 'failed');
  const failure = supervisor.row.messages.find(message => message?.inputs?.childCallFailed)?.inputs.childCallFailed;
  assert.equal(failure?.callId, childCalls[0].id);
  assert.equal(c.root.coordinator.row.messages.some(message => message?.inputs?.childCallFailed), false, 'Coordinator must not receive child-call routing');

  // The sibling child still starts; one rejected child does not cancel the batch.
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  assert.equal(c.root.registry.callRecord(childCalls[1].id).status, 'running');
  assert.equal(c.member('Supervisor', secondId).busy, true);

  await c.invoke('Coordinator', 'cancel_call', { callId: parentCall.callId, reason: 'Test cleanup' });
});

test('child-call capacity is scoped to the immediate parent calls and enforced before creation', () => {
  const module = createSupervisedModuleSpec({ id: 'limit-parent' });
  module.limits = { maxActiveChildCalls: 1 };
  const root = {
    record: { moduleCalls: [{ id: 'child-1', parentCallId: 'parent-1', status: 'running' }] },
    registry: { instance: () => ({ module }) },
  };
  const member = { role: 'Supervisor', instanceId: 'instance-1', assignment: { callId: 'parent-1' } };
  assert.throws(() => ModuleRuntime.prototype.assertChildCallCapacity(root, member, 1), /Active child call limit 1/);
  assert.doesNotThrow(() => ModuleRuntime.prototype.assertChildCallCapacity({ ...root, record: { moduleCalls: [] } }, member, 1));
});

test('a Supervisor leaf child call is reviewed by the parent Reviewer before its entry Agent starts', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const parentModule = createSupervisedModuleSpec({ id: 'leaf-parent' });
  parentModule.limits = { delegateSupervisor: true, maxActiveChildCalls: 2 };
  const parentEntry = await c.library.put('modules', parentModule);
  const leaf = await c.library.latest('modules', 'inspector');
  const parent = await c.invoke('Coordinator', 'instantiate_module', { module: exact(parentEntry), alias: 'leaf-parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const parentId = parent.instanceId;
  const parentCall = await c.invoke('Coordinator', 'call_module', { instanceId: parentId, objective: 'Delegate to a leaf' });
  const created = await c.invoke('Supervisor', 'instantiate_module', { module: exact(leaf), alias: 'leaf' }, { instanceId: parentId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId: parentId });
  const leafId = created.instanceId;
  assert.equal(c.root.registry.instance(leafId).status, 'idle');

  const launched = await c.invoke('Supervisor', 'call_children', {
    calls: [{ instanceId: leafId, objective: 'Inspect the workspace', inputs: { scope: 'workspace' } }],
  }, { instanceId: parentId });
  const child = c.root.registry.callRecord(launched.calls[0].callId);
  assert.equal(child.status, 'validating', 'a Supervisor leaf child waits for parent review');
  assert.equal(c.member('Agent', leafId).busy, false);

  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: parentId });
  assert.equal(c.root.registry.callRecord(child.id).status, 'running');
  assert.equal(c.member('Agent', leafId).busy, true);

  await c.invoke('Coordinator', 'cancel_call', { callId: parentCall.callId, reason: 'Test cleanup' });
});

async function childFixture(t, reviewMode, leaf) {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'policy-parent' });
  module.limits = { delegateSupervisor: true, maxActiveChildCalls: 2, ...(reviewMode ? { reviewMode } : {}) };
  const ref = exact(await c.library.put('modules', module));
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: ref, alias: 'parent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Schedule children' });
  const target = exact(await c.library.latest('modules', leaf ? 'inspector' : 'supervised-team'));
  const child = await c.invoke('Supervisor', 'instantiate_module', { module: target, alias: 'child' }, { instanceId });
  if (!reviewMode) await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  await c.invoke('Provisioner', 'fulfill_provision', {}, { instanceId });
  const spec = { instanceId: child.instanceId, objective: 'Inspect', ...(leaf ? { inputs: { scope: 'workspace' } } : {}) };
  return { c, instanceId, spec };
}

for (const mode of ['off', null]) {
  test(`${mode ?? 'default'}: Supervisor can delegate an explicit leaf without inheriting its parent`, async t => {
    const { c, instanceId, spec } = await childFixture(t, mode, true);
    const { calls: [child] } = await c.invoke('Supervisor', 'call_children', {
      calls: [{ ...spec, isolation: { contextMode: 'explicit' } }],
    }, { instanceId });
    if (!mode) {
      assert.equal(child.status, 'awaiting-review');
      assert.ok(c.member('Reviewer', instanceId).row.messages.at(-1).inputs.childCallScope.isolation.requireFreshSession);
      await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
    } else assert.equal(child.status, 'running');
    const call = c.root.registry.callRecord(child.callId);
    const seat = c.runtime.members.get(call.witnessSessionId);
    assert.equal(seat.explicitContext, true);
    assert.equal(seat.busy, true);
    assert.doesNotMatch(JSON.stringify(seat.row.messages), /Schedule children/);
    await c.invoke('Agent', 'submit_result', { status: 'blocked', divergence: {
      observed: 'no evidence', expected: 'evidence', impact: 'cannot inspect', proposedAdjustment: 'add evidence', evidenceRefs: ['missing'] },
    }, { toolRef: { member: seat, entry: seat.row.options.tools.find(t => t.name === 'submit_result') } });
    assert.equal(call.status, 'failed');
    assert.ok(seat.row.disposed);
  });
}

for (const mode of ['off', 'verify-only', null]) for (const leaf of [true, false]) {
  test(`${mode ?? 'default'}: immediate and FIFO ${leaf ? 'leaf' : 'team'} launches share parent review`, async t => {
    const { c, instanceId, spec } = await childFixture(t, mode, leaf);
    const { calls } = await c.invoke('Supervisor', 'call_children', { calls: [spec, spec] }, { instanceId });
    assert.deepEqual(calls.map(item => item.status), [mode ? 'running' : 'awaiting-review', 'queued']);
    const [first, second] = calls.map(item => c.root.registry.callRecord(item.callId));
    if (!mode) await c.invoke('Reviewer', 'submit_review', { verdict: 'reject', feedback: 'Skip first' }, { instanceId });
    else {
      const seat = c.member(leaf ? 'Agent' : 'Supervisor', spec.instanceId);
      await c.runtime.cancelCall(c.root, c.member('Supervisor', instanceId), first.id);
      await c.runtime.afterTurn(seat, { data: { reason: { kind: 'cancelled' } } });
      await c.drain(c.runtime);
    }
    assert.equal(second.status, mode ? 'running' : 'validating');
    assert.equal(c.member('Reviewer', instanceId).busy, !mode);
    assert.equal(c.member(leaf ? 'Agent' : 'Supervisor', spec.instanceId).busy, Boolean(mode));
  });
}

for (const failAt of [1, 2]) {
  test(`child batch: a failure after staging item ${failAt} publishes no calls, tasks, links or deliveries`, async t => {
    const { c, instanceId, spec } = await childFixture(t, null, false);
    const other = await childInstance(c, instanceId, 'other', exact(await c.library.latest('modules', 'supervised-team')));
    const gate = c.runtime.reviewGate.bind(c.runtime);
    let count = 0;
    c.runtime.reviewGate = async (...args) => {
      const result = await gate(...args);
      if (++count === failAt) throw new Error('injected review failure');
      return result;
    };
    const snapshot = () => {
      const { moduleCalls, moduleInstances, ledger, taskContext, interactions, deliveries } = c.root.record;
      return structuredClone({ moduleCalls, moduleInstances, ledger, taskContext, interactions, deliveries });
    };
    const before = snapshot();
    const calls = [spec, { ...spec, instanceId: other }];
    await assert.rejects(c.invoke('Supervisor', 'call_children', { calls }, { instanceId }), /injected review failure/);
    assert.deepEqual(snapshot(), before);
    c.runtime.reviewGate = gate;
    assert.equal((await c.invoke('Supervisor', 'call_children', { calls }, { instanceId })).calls.length, 2);
  });
}

test('policy approval: pre-publication failure cannot reserve a live leaf seat or expose signed work', async t => {
  const { c, instanceId, spec } = await childFixture(t, 'off', true);
  const seat = c.member('Agent', spec.instanceId);
  const snapshot = () => structuredClone({
    callId: seat.callId, projection: seat.inputProjection, calls: c.root.record.moduleCalls,
    tasks: c.root.record.ledger.tasks, deliveries: c.root.record.deliveries,
    links: c.root.record.taskContext, instances: c.root.record.moduleInstances,
  });
  const before = snapshot();
  c.root.monitor.stageRegistrations = () => { throw new Error('injected monitor failure'); };
  await assert.rejects(c.invoke('Supervisor', 'call_children', { calls: [spec] }, { instanceId }), /injected monitor failure/);
  assert.deepEqual(snapshot(), before);
  assert.equal(seat.busy, false);
});

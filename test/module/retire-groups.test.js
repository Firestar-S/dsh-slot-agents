import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { GroupService } from '../../src/runtime/group-service.js';

// The retirement policy is pure data plus the normal dispose path; this fixture
// keeps the real prototype method and replaces only session disposal.
function fixture() {
  const instances = [
    { id: 'group-a', ownerId: 'root', ownerGroupId: 'root', status: 'idle', activeCallIds: [] },
    { id: 'child-a', ownerId: 'boss', ownerGroupId: 'group-a', status: 'idle', activeCallIds: [] },
    { id: 'group-b', ownerId: 'root', ownerGroupId: 'root', status: 'busy', activeCallIds: ['call-b'] },
    { id: 'group-c', ownerId: 'root', ownerGroupId: 'root', status: 'idle', activeCallIds: [] },
  ];
  const calls = [
    { id: 'call-a', instanceId: 'group-a' },
    { id: 'call-b', instanceId: 'group-b' },
    { id: 'call-c', instanceId: 'group-c' },
  ];
  const tasks = [
    { id: 'task-old', state: 'archived', callIds: ['call-a'], instanceIds: ['group-a', 'child-a'] },
    { id: 'task-busy', state: 'active', callIds: ['call-b'], instanceIds: ['group-b'] },
    { id: 'task-c', state: 'archived', callIds: ['call-c'], instanceIds: ['group-c'] },
  ];
  const root = { id: 'root', coordinator: { role: 'Coordinator' }, agent: { status: 'idle' },
    record: { moduleInstances: instances, moduleCalls: calls, deliveries: [], requests: [] },
    context: { state: { tasks } } };
  const retired = [];
  const runtime = Object.create(ModuleRuntime.prototype);
  runtime.groups = new GroupService(runtime);
  runtime.groups.dispose = async (_root, _member, id) => {
    retired.push(id);
    _root.record.moduleInstances.find(instance => instance.id === id).status = 'retired';
  };
  return { root, runtime, retired };
}

test('archived-task teams retire when no active task, busy call, delivery or request keeps them', async () => {
  const h = fixture();
  const result = await h.runtime.retireCompletedTaskGroups(h.root);
  assert.deepEqual(result.retired, ['group-a', 'group-c'], 'the active task keeps group-b; idle completed groups retire');
  assert.deepEqual(h.retired, ['group-a', 'group-c']);
  assert.equal(h.root.record.moduleInstances.find(instance => instance.id === 'group-b').status, 'busy');
});

test('an active task, pending delivery, open request or busy child prevents group-a retirement', async () => {
  const cases = [
    ['active follow-up', root => root.context.state.tasks.push({ id: 'task-follow-up', state: 'active', callIds: [], instanceIds: ['group-a'] })],
    ['fresh undispatched turn', root => root.context.state.tasks.push({ id: 'task-fresh', state: 'active', callIds: [], instanceIds: [], provisional: true, dispatched: false }), 'active-undispatched-task'],
    ['pending delivery', root => root.record.deliveries.push({ id: 'delivery', state: 'unconfirmed', assignment: { instanceId: 'group-a' }, callId: null })],
    ['open request', root => root.record.requests.push({ id: 'request', status: 'open', assignment: { callId: 'call-a' } })],
    ['busy child', root => { root.record.moduleInstances.find(instance => instance.id === 'child-a').status = 'busy'; }],
    ['late active call', root => { root.record.moduleInstances.find(instance => instance.id === 'group-a').activeCallIds = ['call-late']; }],
  ];
  for (const [name, mutate, skipped] of cases) {
    const h = fixture(); mutate(h.root);
    const result = await h.runtime.retireCompletedTaskGroups(h.root);
    if (skipped) assert.equal(result.skipped, skipped);
    assert.equal(result.retired.includes('group-a'), false, name);
    assert.equal(h.retired.includes('group-a'), false, name);
  }
});

test('a dispatched service task with no module call does not hold unrelated groups', async () => {
  const h = fixture();
  h.root.context.state.tasks.push({ id: 'task-secretary', state: 'active', callIds: [], instanceIds: [], provisional: false, dispatched: true });
  const result = await h.runtime.retireCompletedTaskGroups(h.root);
  assert.deepEqual(result.retired, ['group-a', 'group-c']);
  assert.deepEqual(h.retired, ['group-a', 'group-c']);
});

test('a busy coordinator never mutates instances during retirement reconciliation', async () => {
  const h = fixture();
  h.root.agent.status = 'running';
  const result = await h.runtime.retireCompletedTaskGroups(h.root);
  assert.equal(result.skipped, 'coordinator-not-idle');
  assert.deepEqual(h.retired, []);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { GroupService } from '../../src/runtime/group-service.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';

function fixture() {
  const record = { sessions: [], deliveries: [] };
  const registry = new ModuleInstances(record, { now: () => 42 }); // Same timestamps must not imply a shared retirement.
  const root = { id: 'root', record, registry }, coordinator = { id: root.id };
  const members = new Map(), opened = [], closed = [];
  const runtime = {
    members, owner: (_, member) => member.id,
    instanceSessions: (_, id) => [...members.values()].filter(seat => seat.instanceId === id),
    registerMember: seat => members.set(seat.id, seat),
    async revokeMember(_, seat) {
      members.delete(seat.id);
      record.sessions = record.sessions.filter(item => item.id !== seat.id);
      await seat.row?.dispose();
    },
    sessionQuery: () => null, prepareFixedContext() {},
    async resumeRole(_, seat) { opened.push(seat.id); return { dispose: () => closed.push(seat.id) }; },
  };
  const groups = new GroupService(runtime);
  function create(alias, parent) {
    const { id } = registry.instantiate({ alias, ownerId: parent?.seat.id ?? root.id, ownerGroupId: parent?.id ?? root.id,
      module: createSupervisedModuleSpec({ id: 'team' }) });
    const seat = { id: `seat-${id}`, instanceId: id, role: 'Supervisor', position: 'supervisor' };
    record.sessions.push(seat); runtime.registerMember(seat);
    return { id, seat, item: registry.instance(id) };
  }
  const parent = create('parent');
  const retire = (group = parent, caller = coordinator) => groups.dispose(root, caller, group.id);
  const restore = () => groups.reactivate(root, coordinator, { instanceId: parent.id });
  return { create, parent, retire, restore, registry, record, members, opened, closed, runtime };
}

test('parent retirement includes the replacement and its descendants, never the earlier child generation', async () => {
  const f = fixture(), a = f.create('child', f.parent), old = f.create('nested', a);
  await f.retire(a, f.parent.seat);
  const b = f.create('child', f.parent), current = f.create('nested', b);
  await f.retire();
  f.runtime.sessionQuery = () => ({ read: id => [a.seat.id, old.seat.id].includes(id) ? null : {} });
  for (let round = 0; round < 2; round++) {
    if (round) await f.retire();
    const result = await f.restore();
    assert.deepEqual(result.subtree.map(item => item.id), [f.parent.id, b.id, current.id]);
    assert.deepEqual([...f.members.keys()], [f.parent.seat.id, b.seat.id, current.seat.id]);
    assert.equal(a.item.status, 'retired'); assert.equal(old.item.status, 'retired');
    assert.equal(f.registry.validate(), true);
  }
});

test('legacy records without a shared retirement marker restore only the requested group', async () => {
  const f = fixture(), child = f.create('child', f.parent);
  await f.retire();
  for (const item of f.record.moduleInstances) delete item.retirementBatchId;
  assert.equal((await f.restore()).status, 'idle');
  assert.equal(child.item.status, 'retired');
  assert.deepEqual(f.opened, [f.parent.seat.id]);
});

test('live owner aliases at the root or child and duplicate batch aliases fail before opening Host rows', async () => {
  for (const conflict of ['root', 'child', 'batch']) {
    const f = fixture(), child = f.create('child', f.parent), sibling = f.create('other', f.parent);
    await f.retire();
    if (conflict === 'root') f.create('parent');
    if (conflict === 'child') f.create('child', f.parent);
    if (conflict === 'batch') sibling.item.alias = child.item.alias;
    const before = structuredClone(f.record);
    await assert.rejects(f.restore(), /alias/);
    assert.deepEqual(f.opened, []); assert.deepEqual(f.record, before);
  }
});

test('missing child session blocks the entire batch even when persistence.has returns false', async () => {
  const f = fixture(), child = f.create('child', f.parent);
  await f.retire();
  f.runtime.sessionPersistence = () => ({ has: id => id !== child.seat.id });
  const result = await f.restore();
  assert.equal(result.status, 'resume_failed');
  assert.equal(result.missingSessions[0].sessionId, child.seat.id);
  assert.deepEqual(f.opened, []); assert.equal(f.parent.item.status, 'retired');
});

test('late Host, registry or registration failure rolls back rows, sessions and retirement history', async () => {
  for (const failure of ['host', 'registry', 'registration']) {
    const f = fixture(), child = f.create('child', f.parent);
    await f.retire();
    const before = structuredClone(f.record);
    const resume = f.runtime.resumeRole, reactivate = f.registry.reactivate.bind(f.registry);
    if (failure === 'host') f.runtime.resumeRole = (_, seat) => {
      if (seat.id === child.seat.id) throw new Error('failed child');
      return resume(_, seat);
    };
    if (failure === 'registry') f.registry.reactivate = (...args) => {
      const result = reactivate(...args);
      if (args[0] === child.id && !args[3]?.checkOnly) throw new Error('failed commit');
      return result;
    };
    if (failure === 'registration') f.runtime.registerMember = seat => {
      if (seat.id === child.seat.id) throw new Error('failed registration');
      f.members.set(seat.id, seat);
    };
    assert.equal((await f.restore()).status, 'resume_failed');
    assert.deepEqual(f.closed, [...f.opened].reverse());
    assert.equal(f.members.size, 0); assert.deepEqual(f.record, before);
  }
});

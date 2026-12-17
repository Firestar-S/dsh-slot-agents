import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHandle, resolveHandle, revokeHandle, inspectPeer } from '../../src/runtime/module-peers.js';

function fixture() {
  return { rootId: 'root', moduleInstances: [{ id: 'owner', status: 'busy' }, { id: 'sibling', status: 'idle' }, { id: 'target', status: 'busy' }], sessions: [{ id: 'target-agent', instanceId: 'target', role: 'Agent' }, { id: 'root-clerk', instanceId: null, role: 'Clerk' }] };
}
const descriptor = (mode = 'observe') => ({ rootId: 'root', ownerInstanceId: 'owner', targetSessionId: 'target-agent', targetInstanceId: 'target', mode });
const grant = (record, mode = 'observe') => registerHandle(record, descriptor(mode), { authorize: () => true });
const resolve = (record, handle, operation = 'observe') => resolveHandle(record, handle, { instanceId: 'owner', operation, rootId: 'root' });

test('peer registration requires host exact true, never trusts requested mode or approval-looking data', () => {
  const record = fixture();
  assert.throws(() => registerHandle(record, descriptor()), /authorization denied/);
  assert.deepEqual(record.peerHandles, []);
  for (const authorize of [() => ({ allowed: true }), () => 'true', () => Promise.resolve(true), () => 1]) assert.throws(() => registerHandle(record, descriptor(), { authorize }), /authorization denied/);
  assert.throws(() => registerHandle(record, { ...descriptor(), approved: true }, { authorize: () => true }), /Unknown.*field/);
  const permitted = grant(record);
  assert.match(permitted.handle, /^peer-/); assert.deepEqual(permitted.allowedOperations, ['observe']);
  assert.equal(record.peerHandles.length, 1);
});

test('observe and message handles are independent exact least-authority operations', () => {
  const record = fixture(), observed = grant(record), messaged = grant(record, 'message');
  assert.notEqual(observed.handle, messaged.handle);
  assert.equal(resolve(record, observed.handle).mode, 'observe');
  assert.equal(resolve(record, messaged.handle, 'message').mode, 'message');
  assert.throws(() => resolve(record, observed.handle, 'message'), /does not permit/);
  assert.throws(() => resolve(record, messaged.handle, 'observe'), /does not permit/);
  assert.throws(() => resolve(record, messaged.handle, 'supervise'), /operation/);
  assert.deepEqual(messaged.allowedOperations, ['message']);
});

test('exact root, owner, target instance and session association all gate resolution', () => {
  const record = fixture(), handle = grant(record);
  assert.throws(() => resolveHandle(record, handle.handle, { instanceId: 'sibling', operation: 'observe' }), /owner instance mismatch/);
  assert.throws(() => resolveHandle(record, handle.handle, { instanceId: 'owner', operation: 'observe', rootId: 'other-root' }), /root mismatch/);
  assert.throws(() => registerHandle(record, { ...descriptor(), targetSessionId: 'missing' }, { authorize: () => true }), /not registered/);
  assert.throws(() => registerHandle(record, { ...descriptor(), targetInstanceId: 'sibling' }, { authorize: () => true }), /instance\/session mismatch/);
  record.sessions[0].instanceId = 'sibling';
  assert.throws(() => resolve(record, handle.handle), /missing or changed/);
});

test('missing or retired owner/target and disposed session revoke effective access', () => {
  for (const change of [record => { record.moduleInstances[0].status = 'retired'; }, record => { record.moduleInstances[2].status = 'retired'; }, record => { record.moduleInstances.splice(0, 1); }, record => { record.sessions.splice(0, 1); }]) {
    const record = fixture(), handle = grant(record); change(record);
    assert.throws(() => resolve(record, handle.handle), /retired|missing/);
  }
  const record = fixture(); record.moduleInstances[0].status = 'retired';
  assert.throws(() => grant(record), /retired/);
});

test('observe snapshot is host status only and never copies peer conversations or arbitrary context', () => {
  const record = fixture(), handle = grant(record);
  const snapshot = inspectPeer(record, handle.handle, { instanceId: 'owner', targetStatus: { sessionId: 'target-agent', live: true, busy: true, role: 'Agent', transcript: 'secret', inputs: { password: 'secret' }, result: 'secret', context: 'secret' } });
  assert.deepEqual(snapshot, { handle: handle.handle, targetSessionId: 'target-agent', targetInstanceId: 'target', live: true, instanceStatus: 'busy', busy: true, role: 'Agent' });
  assert.equal(JSON.stringify(snapshot).includes('secret'), false);
  assert.throws(() => inspectPeer(record, handle.handle, { instanceId: 'owner', targetStatus: { sessionId: 'target-agent', live: false } }), /not live/);
  assert.throws(() => inspectPeer(record, handle.handle, { instanceId: 'owner', targetStatus: { sessionId: 'other', live: true } }), /Exact live target/);
  assert.throws(() => inspectPeer(record, handle.handle, { instanceId: 'owner', targetStatus: { sessionId: 'target-agent', live: true, busy: 'yes' } }), /boolean/);
});

test('host revocation is idempotent, survives JSON persistence and never claims rollback', () => {
  const record = fixture(), handle = grant(record, 'message');
  const restored = JSON.parse(JSON.stringify(record));
  assert.equal(resolve(restored, handle.handle, 'message').targetSessionId, 'target-agent');
  const revoked = revokeHandle(restored, handle.handle, { reason: 'Task group retired' });
  assert.equal(revoked.active, false); assert.equal(revoked.revocationReason, 'Task group retired');
  assert.deepEqual(revokeHandle(restored, handle.handle, { reason: 'Repeated revoke' }), revoked);
  assert.throws(() => resolve(restored, handle.handle, 'message'), /revoked/);
  assert.equal('externalEffectsRolledBack' in revoked, false);
  assert.equal(record.peerHandles[0].active, true, 'restored registry mutation independent of original snapshot');
});

test('native root service session targets work without inventing a target instance', () => {
  const record = fixture();
  const handle = registerHandle(record, { rootId: 'root', ownerInstanceId: 'owner', targetSessionId: 'root-clerk', mode: 'observe' }, { authorize: () => true });
  assert.equal(resolve(record, handle.handle).targetSessionId, 'root-clerk');
  const snapshot = inspectPeer(record, handle.handle, { instanceId: 'owner', targetStatus: { sessionId: 'root-clerk', live: true, role: 'Clerk', busy: false } });
  assert.equal('targetInstanceId' in snapshot, false); assert.equal('instanceStatus' in snapshot, false);
});

test('returned handle snapshots are detached and corrupted persisted policy fails closed', () => {
  const record = fixture(), handle = grant(record);
  handle.mode = 'message'; handle.allowedOperations.push('message');
  assert.equal(resolve(record, handle.handle).mode, 'observe');
  const copy = resolve(record, handle.handle); copy.active = false;
  assert.equal(resolve(record, handle.handle).active, true);
  record.peerHandles[0].allowedOperations.push('message');
  assert.throws(() => resolve(record, handle.handle), /operations/);
  const duplicate = fixture(), original = grant(duplicate); duplicate.peerHandles.push(structuredClone(original));
  assert.throws(() => resolve(duplicate, original.handle), /Duplicate/);
});

test('data-only descriptor validation rejects getters without executing them', () => {
  const record = fixture(), data = descriptor(); let called = false;
  Object.defineProperty(data, 'mode', { enumerable: true, get() { called = true; return 'observe'; } });
  assert.throws(() => registerHandle(record, data, { authorize: () => true }), /accessor/);
  assert.equal(called, false);
  assert.equal(record.peerHandles.length, 0);
});

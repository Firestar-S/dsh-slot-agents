import { randomUUID } from 'node:crypto';
import { clone } from '../store/canonical.js';
import { ALL_ROLES } from '../core/roles.js';

const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const text = (value, label) => { assert(typeof value === 'string' && value.trim() && value.length <= 512, `${label} must be nonempty bounded text`); return value; };
const modes = new Set(['observe', 'message']);
function registry(record) {
  assert(object(record), 'Native root record is required');
  text(record.rootId, 'record.rootId');
  record.peerHandles ??= [];
  assert(Array.isArray(record.peerHandles), 'peerHandles must be an array');
  const seen = new Set();
  for (const entry of record.peerHandles) {
    assert(object(entry), 'Invalid peer handle record');
    text(entry.handle, 'handle');
    assert(!seen.has(entry.handle), 'Duplicate peer handle identity'); seen.add(entry.handle);
    assert(entry.rootId === record.rootId, 'Peer handle root mismatch');
    text(entry.ownerInstanceId, 'ownerInstanceId'); text(entry.targetSessionId, 'targetSessionId');
    if (own(entry, 'targetInstanceId')) text(entry.targetInstanceId, 'targetInstanceId');
    assert(modes.has(entry.mode) && typeof entry.active === 'boolean', 'Invalid peer handle policy');
    assert(Array.isArray(entry.allowedOperations) && entry.allowedOperations.length === 1 && entry.allowedOperations[0] === entry.mode, 'Peer handle operations do not match host mode');
  }
  return record.peerHandles;
}
function liveInstance(record, id, label) {
  const instance = record.moduleInstances?.find(value => value.id === id);
  assert(instance && instance.status !== 'retired', `${label} instance is missing or retired`);
  return instance;
}

/**
 * Host-only creation of opaque least-authority peer handles. A requested mode is
 * never authorization: injected host policy must return exactly true. The record
 * must already contain live native owner/target identities. No model tool should
 * expose this registration directly. The host serializes and persists mutation.
 * Message grants do not implicitly grant observation (nor vice versa).
 */
export function registerHandle(record, descriptor, { authorize = () => false } = {}) {
  const entries = registry(record), value = clone(descriptor);
  assert(object(value), 'Peer handle descriptor must be data-only');
  for (const key of Object.keys(value)) assert(['ownerInstanceId', 'targetSessionId', 'targetInstanceId', 'mode', 'rootId'].includes(key), `Unknown peer handle descriptor field ${key}`);
  assert(value.rootId === record.rootId, 'Peer registration root mismatch');
  text(value.ownerInstanceId, 'ownerInstanceId'); text(value.targetSessionId, 'targetSessionId');
  if (own(value, 'targetInstanceId')) text(value.targetInstanceId, 'targetInstanceId');
  assert(modes.has(value.mode), 'Peer mode must be observe or message');
  liveInstance(record, value.ownerInstanceId, 'Owner');
  if (own(value, 'targetInstanceId')) liveInstance(record, value.targetInstanceId, 'Target');
  const session = record.sessions?.find(item => item.id === value.targetSessionId);
  assert(session, 'Peer target session is not registered in this root');
  assert(!session.explicitContext, 'Explicit-context seats do not receive peer messages');
  assert((session.instanceId ?? null) === (value.targetInstanceId ?? null), 'Peer target instance/session mismatch');
  assert(typeof authorize === 'function' && authorize(clone(value)) === true, 'Host peer handle authorization denied');
  const entry = { handle: `peer-${randomUUID()}`, ...value, allowedOperations: [value.mode], active: true, createdAt: Date.now() };
  assert(!entries.some(item => item.handle === entry.handle), 'Peer handle identity collision');
  entries.push(clone(entry));
  return clone(entry);
}

/** Authorization only. Runtime separately verifies the actual target live row. */
export function resolveHandle(record, handle, { instanceId, operation, rootId = record?.rootId } = {}) {
  const entries = registry(record);
  text(handle, 'handle'); text(instanceId, 'instanceId');
  assert(rootId === record.rootId, 'Peer resolution root mismatch');
  assert(modes.has(operation), 'Peer operation must be observe or message');
  const entry = entries.find(item => item.handle === handle);
  assert(entry && entry.active, 'Peer handle is unknown or revoked');
  assert(entry.ownerInstanceId === instanceId, 'Peer handle owner instance mismatch');
  assert(entry.mode === operation && entry.allowedOperations.includes(operation), `Peer handle does not permit ${operation}`);
  liveInstance(record, instanceId, 'Owner');
  if (entry.targetInstanceId) liveInstance(record, entry.targetInstanceId, 'Target');
  const session = record.sessions?.find(item => item.id === entry.targetSessionId);
  assert(session && (session.instanceId ?? null) === (entry.targetInstanceId ?? null), 'Peer target session is missing or changed');
  assert(!session.explicitContext, 'Explicit-context seats do not receive peer messages');
  return clone(entry);
}

/** Host-only revocation. Does not cancel work or claim external-effect rollback. */
export function revokeHandle(record, handle, { reason = 'Revoked by host' } = {}) {
  const entries = registry(record); text(handle, 'handle'); text(reason, 'reason');
  const entry = entries.find(item => item.handle === handle); assert(entry, 'Unknown peer handle');
  if (entry.active) { entry.active = false; entry.revokedAt = Date.now(); entry.revocationReason = reason; }
  return clone(entry);
}

/**
 * Observe only explicit host status fields. Never include arbitrary instance,
 * session, assignment, input, output or conversation envelopes. Status is supplied
 * by host facts, not read from a user-authored handle or external session API.
 */
export function inspectPeer(record, handle, { instanceId, rootId = record?.rootId, targetStatus } = {}) {
  const entry = resolveHandle(record, handle, { instanceId, rootId, operation: 'observe' });
  assert(object(targetStatus) && targetStatus.sessionId === entry.targetSessionId, 'Exact live target status required');
  assert(targetStatus.live === true, 'Peer target is not live');
  const instance = entry.targetInstanceId ? liveInstance(record, entry.targetInstanceId, 'Target') : null;
  const snapshot = { handle: entry.handle, targetSessionId: entry.targetSessionId, ...(entry.targetInstanceId ? { targetInstanceId: entry.targetInstanceId } : {}), live: true };
  if (instance) snapshot.instanceStatus = instance.status;
  if (own(targetStatus, 'busy')) { assert(typeof targetStatus.busy === 'boolean', 'Peer busy status must be boolean'); snapshot.busy = targetStatus.busy; }
  if (own(targetStatus, 'role')) { assert(ALL_ROLES.includes(targetStatus.role), 'Peer role status is invalid'); snapshot.role = targetStatus.role; }
  return snapshot;
}

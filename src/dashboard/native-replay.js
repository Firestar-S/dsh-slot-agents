import { clone, sha256 } from '../store/canonical.js';
import { validateModuleRecord } from '../runtime/module-state.js';

const ENVELOPE = 'slot-agents/module-state-envelope';
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim().length > 0;
const time = value => Number.isSafeInteger(value) && value >= 0;
const numberFields = new Set(['createdAt', 'updatedAt', 'finishedAt', 'retiredAt', 'acceptedAt', 'archivedAt', 'sentAt', 'acknowledgedAt', 'detectedAt', 'lastObservedAt', 'startedAt', 'lastEvaluatedAt', 'tokens', 'requests', 'toolCalls', 'failures', 'successes', 'consecutiveFailures']);
function pick(value, keys) {
  const result = {};
  for (const key of keys) if (Object.hasOwn(value, key)) {
    const entry = value[key];
    if (entry === null || (numberFields.has(key) ? time(entry) : typeof entry === 'string')) result[key] = entry;
    else throw new Error('原生快照的投影字段无效');
  }
  return result;
}
function strings(value) {
  if (!Array.isArray(value) || value.some(id => !text(id))) throw new Error('原生快照的标识符列表无效');
  return [...value];
}
function fail(diagnostics = []) {
  const error = new Error('原生模块快照无效或不完整');
  error.code = 'INVALID_NATIVE_SNAPSHOT'; error.diagnostics = diagnostics;
  throw error;
}
function links(record) {
  const diagnostics = [];
  const collections = { instances: record.moduleInstances, calls: record.moduleCalls, sessions: record.sessions,
    tasks: record.taskContext?.tasks ?? [], requests: record.requests, deliveries: record.deliveries };
  const ids = {};
  for (const [collection, rows] of Object.entries(collections)) {
    ids[collection] = new Set();
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!text(row?.id)) continue;
      if (ids[collection].has(row.id)) diagnostics.push({ code: 'duplicate-identity', collection, id: row.id });
      ids[collection].add(row.id);
    }
  }
  const ref = (collection, row, field, target, id = row?.[field]) => {
    if (id !== undefined && id !== null && !ids[target].has(id)) diagnostics.push({ code: 'orphan-reference', collection, id: text(row.id) ? row.id : null, field, target });
  };
  for (const row of record.moduleCalls ?? []) { ref('calls', row, 'instanceId', 'instances'); ref('calls', row, 'parentCallId', 'calls'); }
  for (const row of record.sessions ?? []) { ref('sessions', row, 'instanceId', 'instances'); ref('sessions', row, 'callId', 'calls'); }
  for (const row of record.deliveries ?? []) { ref('deliveries', row, 'sessionId', 'sessions'); ref('deliveries', row, 'callId', 'calls'); }
  for (const row of record.requests ?? []) {
    if (row.from !== record.rootId) ref('requests', row, 'from', 'sessions');
    if (row.to !== record.rootId) ref('requests', row, 'to', 'sessions');
    ref('requests', row, 'callId', 'calls', row.assignment?.callId);
  }
  for (const row of collections.tasks) for (const [field, target] of [['callIds', 'calls'], ['instanceIds', 'instances']]) {
    const seen = new Set();
    for (const id of row[field] ?? []) {
      if (seen.has(id)) diagnostics.push({ code: 'duplicate-reference', collection: 'tasks', id: text(row.id) ? row.id : null, field });
      seen.add(id); ref('tasks', row, field, target, id);
    }
  }
  return diagnostics;
}

/** Offline, human-only projection. No MAC key, ledger, Host or live services are consulted.
 * This is NOT a restorable runtime record or an authorization surface.
 * Unknown record additions and all business text/definitions are deliberately omitted.
 */
export function replayNativeSnapshot(input) {
  let envelope;
  try { envelope = typeof input === 'string' ? JSON.parse(input) : clone(input); } catch { fail(); }
  if (!object(envelope) || envelope.format !== ENVELOPE || envelope.version !== 1) {
    const error = new Error('不支持该原生快照格式或版本（不支持旧版工作流）');
    error.code = 'UNSUPPORTED_NATIVE_SNAPSHOT'; throw error;
  }
  if (!text(envelope.rootId) || typeof envelope.mac !== 'string' || !/^[a-f0-9]{64}$/i.test(envelope.mac) || !object(envelope.body) || envelope.body.rootId !== envelope.rootId) fail();
  let record, diagnostics = [];
  try {
    // The validator clones, validates native module contracts, and never opens files.
    diagnostics = links(envelope.body);
    record = validateModuleRecord(envelope.body);
    if (!time(record.createdAt) || !time(record.updatedAt)) fail();
    if (record.taskContext !== undefined && (!object(record.taskContext) || record.taskContext.version !== 1 || !Array.isArray(record.taskContext.tasks))) fail();
    for (const task of record.taskContext?.tasks ?? []) {
      if (!text(task.id) || !['active', 'archived'].includes(task.state) || !time(task.createdAt)) fail();
      strings(task.callIds); strings(task.instanceIds);
      if (task.archivedAt !== undefined && !time(task.archivedAt)) fail();
    }
    for (const request of record.requests) if (!object(request) || !text(request.id) || !text(request.from) || !text(request.to) || !['open', 'resolved'].includes(request.status)) fail();
    if (diagnostics.some(item => item.code === 'duplicate-identity')) fail(diagnostics);
    const supervision = [];
    if (record.supervision !== undefined && !object(record.supervision)) fail();
    for (const [ownerId, snapshot] of Object.entries(record.supervision ?? {})) {
      if (!object(snapshot) || ![1, 2, 3].includes(snapshot.version) || snapshot.rootId !== record.rootId || snapshot.bId !== ownerId || !object(snapshot.state?.tasks)) fail();
      const { digest, ...body } = snapshot;
      if (digest !== sha256(body)) fail(); // Unkeyed corruption checksum, NOT MAC verification.
      for (const [callId, stats] of Object.entries(snapshot.state.tasks)) {
        if (!object(stats)) fail();
        for (const field of ['tokens', 'requests', 'toolCalls', 'failures', 'successes', 'startedAt']) if (!time(stats[field])) fail();
        supervision.push({ ownerId, callId, ...pick(stats, ['tokens', 'requests', 'toolCalls', 'failures', 'successes', 'consecutiveFailures', 'startedAt', 'lastEvaluatedAt']),
          automaticCancellation: false });
        if (!record.moduleCalls.some(call => call.id === callId)) diagnostics.push({ code: 'orphan-reference', collection: 'supervision', id: callId, field: 'callId', target: 'calls' });
      }
    }
    const sessions = record.sessions.map(row => ({ ...pick(row, ['id', 'role', 'instanceId', 'ownerId', 'position', 'callId', 'createdAt', 'updatedAt']), live: false, historical: true, available: false }));
    if (!sessions.some(row => row.id === record.rootId)) sessions.unshift({ id: record.rootId, role: 'Coordinator', live: false, historical: true, available: false });
    const projection = {
      format: 'slot-agents/native-replay-snapshot', version: 1, mode: 'projection-only', integrity: 'not-verified',
      humanReadOnly: true, capabilities: { mutate: false, manage: false, execute: false, restore: false },
      root: { ...pick(record, ['rootId', 'createdAt', 'updatedAt']), enabled: record.enabled, paused: record.paused, live: false, historical: true },
      instances: record.moduleInstances.map(row => ({ ...pick(row, ['id', 'alias', 'ownerId', 'ownerGroupId', 'groupId', 'status', 'createdAt', 'retiredAt']), activeCallIds: strings(row.activeCallIds) })),
      calls: record.moduleCalls.map(row => pick(row, ['id', 'instanceId', 'ownerId', 'parentCallId', 'taskId', 'status', 'acceptance', 'createdAt', 'updatedAt', 'finishedAt', 'acceptedAt'])),
      sessions,
      tasks: (record.taskContext?.tasks ?? []).map(row => ({ ...pick(row, ['id', 'state', 'createdAt', 'archivedAt']), callIds: strings(row.callIds), instanceIds: strings(row.instanceIds) })),
      requests: record.requests.map(row => ({ ...pick(row, ['id', 'from', 'to', 'type', 'status', 'createdAt', 'updatedAt']), ...pick(row.assignment ?? {}, ['callId', 'instanceId', 'taskId']), canResolve: false })),
      deliveries: record.deliveries.map(row => ({ ...pick(row, ['id', 'sessionId', 'callId', 'state', 'createdAt', 'updatedAt', 'sentAt', 'acknowledgedAt']), canAbandon: false })),
      supervision, diagnostics,
    };
    projection.summary = Object.fromEntries(['instances', 'calls', 'sessions', 'tasks', 'requests', 'deliveries', 'supervision'].map(key => [key, projection[key].length]));
    return projection;
  } catch { fail(diagnostics); }
}

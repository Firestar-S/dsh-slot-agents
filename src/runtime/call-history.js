import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { sha256 } from '../store/canonical.js';

const KIND = 'module-history';
const FINAL = new Set(['completed', 'rejected', 'cancelled', 'superseded']);
const MAX_CALLS = 32;
const TARGET_BYTES = 512 * 1024;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

/** Only cool complete trees explicitly owned by archived tasks. A shared
 * instance is NOT evidence of ownership. Never detach pending work. */
function eligible(record, busy) {
  const calls = new Map(record.moduleCalls.map(call => [call.id, call]));
  const trees = new Map();
  for (const call of calls.values()) {
    let top = call;
    while (top.parentCallId) top = calls.get(top.parentCallId);
    trees.set(call.id, top.id);
  }
  const archived = new Set(), blocked = new Set();
  const block = id => blocked.add(trees.get(id));
  for (const task of record.taskContext.tasks) for (const id of task.callIds ?? []) {
    if (task.state === 'archived') archived.add(id);
    else block(id);
  }
  const tasks = new Map();
  for (const call of calls.values()) {
    if (!archived.has(call.id) || !CALL_TERMINAL.has(call.status) || call.promotion && !call.promotion.callId ||
        (call.status === 'succeeded' && call.acceptance === 'pending')) block(call.id);
    for (const id of [call.taskId, ...(call.assignments ?? []).map(a => a.taskId)]) {
      if (id) tasks.set(id, call.id);
    }
  }
  for (const task of Object.values(record.ledger.tasks)) {
    const id = task.definition.context?.callId;
    if (id && tasks.has(task.id) && tasks.get(task.id) !== id) {
      block(id); block(tasks.get(task.id));
    }
    if (id) tasks.set(task.id, id);
    if (!FINAL.has(task.status)) block(tasks.get(task.id));
  }
  function protect(assignment) {
    block(assignment?.callId); block(assignment?.targetCallId); block(tasks.get(assignment?.taskId));
  }
  for (const assignment of busy) protect(assignment);
  for (const item of record.deliveries) if (DELIVERY_PENDING.has(item.state)) {
    block(item.callId); protect(item.assignment);
  }
  for (const item of record.requests) if (['open', 'escalated'].includes(item.status)) {
    block(item.ownerCallId); protect(item.assignment);
  }
  for (const query of record.queries ?? []) if (['searching', 'running'].includes(query.status)) {
    block(query.callId); protect(query.resume);
  }
  const rows = new Map();
  for (const callId of archived) if (trees.has(callId) && !blocked.has(trees.get(callId)) && !Object.hasOwn(record.history?.calls ?? {}, callId)) {
    rows.set(callId, { callId, tasks: [], deliveries: [], interactions: [] });
  }
  for (const [id, callId] of tasks) {
    const task = record.ledger.tasks[id];
    if (task) rows.get(callId)?.tasks.push(task);
  }
  for (const item of record.deliveries) rows.get(item.callId)?.deliveries.push(item);
  for (const item of record.interactions) rows.get(item.header?.callId)?.interactions.push(item);
  return [...rows.values()].filter(row => row.tasks.length || row.deliveries.length || row.interactions.length);
}

/** Bind exact immutable packs to the hot snapshot in one anchored transaction.
 * Chunking amortizes fsync without making a single lookup read the whole root.
 * A single large call is kept intact even when it exceeds the target. */
export function stageHistory(tx, snapshot, busy) {
  if (!snapshot.taskContext?.tasks?.length) return null;
  const rows = eligible(snapshot, busy);
  if (!rows.length) return null;
  const history = snapshot.history ??= { packs: {}, calls: {} };
  snapshot.version = 2;
  let batch = [], bytes = 0;
  const flush = () => {
    const id = sha256(batch.map(row => row.callId));
    const ref = tx.put(KIND, id, { version: 1, rootId: snapshot.rootId, rows: batch });
    history.packs[id] = ref;
    for (const row of batch) history.calls[row.callId] = id;
    batch = []; bytes = 0;
  };
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (batch.length && (batch.length >= MAX_CALLS || bytes + size > TARGET_BYTES)) flush();
    batch.push(row); bytes += size;
  }
  flush();
  // Patch only the cooled fields. The live record may have received unrelated
  // Host observations while fsync was in progress. Preserve its object identity.
  const cooled = new Set(rows.map(row => row.callId));
  const stubs = rows.flatMap(row => row.tasks.map(task => ({
    id: task.id, ownerId: task.ownerId, status: 'archived', archived: true, finalStatus: task.status,
    revision: task.revision, hash: task.hash, boundAgentId: task.boundAgentId ?? null,
    history: task.versions.map(({ revision, hash }) => ({ revision, hash })), historyCallId: row.callId,
  })));
  function publish(record) {
    record.version = 2;
    record.history = history;
    for (const stub of stubs) {
      delete record.ledger.tasks[stub.id];
      record.ledger.archived[stub.id] = stub;
    }
    for (const delivery of record.deliveries) if (cooled.has(delivery.callId)) {
      delete delivery.envelope; delete delivery.payload;
    }
    // The envelope may be shared with a delivery. Replace rather than mutate it.
    record.interactions = record.interactions.map(item => cooled.has(item.header?.callId)
      ? { header: item.header } : item);
  }
  publish(snapshot);
  return publish;
}

export function validateHistory(record, store) {
  const history = record.history;
  if (record.version === 1 && history === undefined) return;
  if (record.version !== 2 || !history?.packs || !history.calls) throw new Error('Invalid history index');
  const indexed = new Set(Object.keys(history.calls));
  for (const call of record.moduleCalls) if (indexed.delete(call.id)) {
    if (!CALL_TERMINAL.has(call.status) || !Object.hasOwn(history.packs, history.calls[call.id])) throw new Error('Invalid history call');
  }
  if (indexed.size) throw new Error('Unknown history call');
  const usedPacks = new Set(Object.values(history.calls));
  for (const [id, ref] of Object.entries(history.packs)) {
    if (!usedPacks.has(id)) throw new Error('Unreferenced history pack');
    if (!digest(id) || !digest(ref?.hash) || !Number.isSafeInteger(ref.revision) || ref.revision < 1) throw new Error('Invalid history reference');
    if (store) {
      const active = store.activeRef(KIND, id);
      if (active?.revision !== ref.revision || active.hash !== ref.hash) throw new Error('History reference mismatch');
    }
  }
  for (const item of record.deliveries) if (DELIVERY_PENDING.has(item.state) && Object.hasOwn(history.calls, item.callId)) throw new Error('Pending delivery cannot be cold');
  for (const task of Object.values(record.ledger.archived)) if (task.historyCallId &&
    (!Object.hasOwn(history.calls, task.historyCallId) || Object.hasOwn(record.ledger.tasks, task.id))) throw new Error('Invalid historical task');
}

/** Internal only. Selectors are exact call identities, never paths or revisions.
 * No hydration into live state; no unrelated rows escape a shared pack. */
export async function readHistory(store, record, callIds) {
  const history = record.history;
  const found = new Map();
  if (!history) return found;
  const groups = new Map();
  for (const callId of callIds) {
    if (!Object.hasOwn(history.calls, callId)) continue;
    const id = history.calls[callId];
    if (!groups.has(id)) groups.set(id, new Set());
    groups.get(id).add(callId);
  }
  for (const [id, wanted] of groups) {
    const ref = history.packs[id], active = store.activeRef(KIND, id);
    if (!ref || active?.revision !== ref.revision || active.hash !== ref.hash) throw new Error('History reference mismatch');
    const pack = await store.get(KIND, id, ref.revision);
    if (pack.version !== 1 || pack.rootId !== record.rootId || sha256(pack) !== ref.hash ||
        sha256(pack.rows.map(row => row.callId)) !== id) throw new Error('Invalid history pack');
    for (const row of pack.rows) if (wanted.delete(row.callId)) {
      if (row.tasks.some(task => record.ledger.archived[task.id]?.historyCallId !== row.callId) ||
          row.deliveries.some(item => item.callId !== row.callId) ||
          row.interactions.some(item => item.header?.callId !== row.callId || item.header.rootId !== record.rootId)) throw new Error('History ownership mismatch');
      found.set(row.callId, row);
    }
    if (wanted.size) throw new Error('History call missing from pack');
  }
  return found;
}

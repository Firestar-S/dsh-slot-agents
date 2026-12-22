import { ROLE } from '../core/roles.js';
import { clone, sha256 } from '../store/canonical.js';

const id = value => typeof value === 'string' && value.trim().length > 0;

/** Only identifiers cross the caller boundary. Persisted references must also pin the result. */
export function normalizeResultRefs(refs, { requireHash = false } = {}) {
  if (!Array.isArray(refs) || !refs.length || refs.length > 16) throw new Error('resultRefs requires 1–16 references');
  const items = clone(refs), seen = new Set();
  for (const item of items) {
    if (!id(item?.callId) || (item.taskId !== undefined && !id(item.taskId)) ||
        Object.keys(item).some(key => !['callId', 'taskId', 'resultHash'].includes(key))) {
      throw new Error('Invalid resultRefs entry: expected {callId, taskId?, resultHash?}');
    }
    if ((requireHash || item.resultHash !== undefined) &&
        (typeof item.resultHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.resultHash))) {
      throw new Error('resultRefs requires a valid resultHash');
    }
    const key = JSON.stringify([item.callId, item.taskId ?? null]);
    if (seen.has(key)) throw new Error('Duplicate resultRefs entry');
    seen.add(key);
  }
  return items;
}

// Entry agents settle their own call task. Supervised workers settle a separate
// execute task; never substitute a Supervisor's report or a model-facing preview.
function resolveOne(root, call, ref) {
  const { taskId } = ref;
  let work;
  if (taskId !== undefined) {
    work = call.assignments?.find(item => item.taskId === taskId);
    if (work?.operation !== 'work' || work.status !== 'accepted' || work.resultAccepted !== true) {
      throw new Error('resultRefs taskId must identify accepted work of the referenced call');
    }
  }
  const source = taskId ?? call.taskId;
  const task = root.ledger.getTask(source);
  const context = task.definition?.context;
  if (!id(source) || task.id !== source || task.status !== 'completed' || task.result?.status !== 'succeeded' ||
      task.definition?.target?.role !== ROLE.Agent || context?.callId !== call.id || context.instanceId !== call.instanceId ||
      context.contractHash !== call.contractHash || !id(task.dispatch?.agentId)) {
    throw new Error('resultRefs requires a completed original Agent result; for supervised calls supply a work taskId');
  }
  const resultHash = sha256(task.result);
  if (work) {
    if (context.operation !== 'execute' || task.dispatch.agentId !== work.workerId || task.dispatch.agentId !== work.witnessSessionId) {
      throw new Error('resultRefs work dispatch mismatch');
    }
  } else if (task.ownerId !== call.ownerId || task.dispatch.agentId !== call.witnessSessionId || sha256(call.result) !== resultHash) {
    throw new Error('resultRefs entry result does not match the original ledger');
  }
  if (ref.resultHash !== undefined && ref.resultHash !== resultHash) throw new Error('resultRefs resultHash mismatch');
  return { ...ref, resultHash, result: clone(task.result) };
}

export function resolveResultRefs(root, ownerId, refs) {
  if (!id(ownerId)) throw new Error('resultRefs requires an owner');
  return normalizeResultRefs(refs).map(ref => {
    const call = root.registry.callRecord(ref.callId, ownerId);
    if (call.id !== ref.callId || call.ownerId !== ownerId || call.status !== 'succeeded' || call.acceptance !== 'accepted') {
      throw new Error('resultRefs requires a succeeded, accepted call of this owner');
    }
    return resolveOne(root, call, ref);
  });
}

/** inspect_call remains available after archival; advertise only resolvable originals. */
export function availableResultRefs(root, ownerId, call) {
  if (!id(ownerId) || call.ownerId !== ownerId || call.status !== 'succeeded' || call.acceptance !== 'accepted') return [];
  const refs = [];
  const add = ref => {
    try {
      const { resultHash } = resolveOne(root, call, ref);
      refs.push({ ...ref, resultHash });
    } catch { /* missing, archived or inconsistent original */ }
  };
  if (call.witnessSessionId) add({ callId: call.id });
  for (const work of call.assignments ?? []) {
    if (work.operation === 'work' && work.status === 'accepted') add({ callId: call.id, taskId: work.taskId });
  }
  return refs;
}

// Human-only read surface. The caller MUST obtain root from an authenticated
// root-scoped route; this module never resolves roots, restores runtime, or writes.
const CALL_KEYS = ['id', 'instanceId', 'ownerId', 'parentCallId', 'taskId', 'objective', 'inputs', 'constraints',
  'acceptanceCriteria', 'outputContract', 'moduleRef', 'definitionHash', 'bindingsHash', 'contractHash',
  'status', 'acceptance', 'acceptanceReason', 'acceptedAt', 'createdAt', 'updatedAt', 'finishedAt',
  'result', 'work', 'reviewFailure', 'cancellation'];
const TASK_KEYS = ['id', 'state', 'createdAt', 'archivedAt', 'provisional', 'dispatched', 'callIds', 'instanceIds', 'summary', 'control', 'lifecycle'];
const CONTEXT_KEYS = ['operation', 'instanceId', 'callId', 'position', 'steps', 'executionTools', 'inputs',
  'contractHash', 'workId', 'ownerId'];
const SIGNATURE_KEYS = ['rootId', 'taskId', 'revision', 'hash', 'signerId', 'role', 'verdict'];
// Defense in depth for arbitrary business JSON, never a promise to detect secrets
// embedded in free text. Auth/config blobs are not business result fields.
const sensitive = key => /(?:secret|password|passwd|credential|authorization|cookie|private.?key|api.?key|access.?key|token|signature|config)/i.test(key) ||
  ['__proto__', 'constructor', 'prototype'].includes(key);
function safe(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(item => safe(item) ?? null);
  if (!value || typeof value !== 'object') return undefined;
  return Object.fromEntries(Object.entries(value).filter(([key]) => key === 'signatures' || !sensitive(key))
    .map(([key, item]) => [key, key === 'signatures' ? array(item).map(entry => pick(entry, SIGNATURE_KEYS)) : safe(item)])
    .filter(([, item]) => item !== undefined));
}
const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined)
  .map(key => [key, safe(value[key])]));
const array = value => Array.isArray(value) ? value : [];
const definitionView = definition => ({ ...pick(definition, ['objective', 'agentId', 'target', 'constraints', 'acceptance', 'budget']),
  context: pick(definition?.context, CONTEXT_KEYS) });
function ledgerView(task) {
  return { ...pick(task, ['id', 'ownerId', 'revision', 'hash', 'status', 'boundAgentId', 'result', 'cancellation', 'archived', 'finalStatus', 'createdAt', 'updatedAt', 'completedAt', 'archivedAt']),
    definition: definitionView(task.definition),
    dispatch: task.dispatch ? { ...pick(task.dispatch, ['rootId', 'taskId', 'ownerId', 'agentId', 'revision', 'hash', 'dispatchedAt']),
      definition: definitionView(task.dispatch.definition) } : null,
    signatures: array(task.signatures).map(value => pick(value, SIGNATURE_KEYS)) };
}
function unknown() { const error = new Error('Unknown task or call in this root'); error.code = 'DOSSIER_NOT_FOUND'; return error; }
function id(value) { return typeof value === 'string' && value.trim().length > 0; }

/** Read three distinct identities: human task-group, module call, signed ledger
 * task/work round. No model or Coordinator projection is produced. options may
 * disable optional exact-call record projections with includeRecords:false.
 * Returning this JSON to models is explicitly outside this API's contract.
 */
export async function readTaskDossier(root, selector = {}, options = {}) {
  if (!root || !id(root.id) || (root.ledger?.rootId !== undefined && root.ledger.rootId !== root.id)) throw unknown();
  const { taskId, callId } = selector;
  if ((!id(taskId) && !id(callId)) || (taskId !== undefined && !id(taskId)) || (callId !== undefined && !id(callId))) throw unknown();
  const groups = array(root.context?.state?.tasks);
  const group = taskId === undefined ? null : groups.find(task => task.id === taskId);
  if (taskId !== undefined && !group) throw unknown();
  // Only registry-backed calls prove membership; record contents alone do not.
  const registryCalls = array(root.registry?.record?.moduleCalls);
  const getCall = value => {
    if (!id(value) || typeof root.registry?.callRecord !== 'function') return null;
    try { const call = root.registry.callRecord(value); return call?.id === value ? call : null; } catch { return null; }
  };
  const selected = callId === undefined ? null : getCall(callId);
  if (callId !== undefined && !selected) throw unknown();
  const errors = [];
  const note = (source, code, identity) => errors.push({ source, code, ...(identity ? { id: identity } : {}) });
  const chosen = new Map();
  for (const value of group ? array(group.callIds) : [callId]) {
    const call = getCall(value);
    if (call) chosen.set(call.id, call); else note('registry', 'MISSING_LINKED_CALL', value);
  }
  // Include nested descendants, never siblings/ancestors or the whole root.
  for (let changed = true; changed;) {
    changed = false;
    for (const candidate of registryCalls) if (chosen.has(candidate.parentCallId) && !chosen.has(candidate.id)) {
      const call = getCall(candidate.id);
      if (call) { chosen.set(call.id, call); changed = true; }
    }
  }
  if (selected && group && !chosen.has(selected.id)) throw unknown();
  if (selected) {
    // A call filter narrows a task-group to that call and its descendants.
    const descendants = new Set([selected.id]);
    for (let changed = true; changed;) {
      changed = false;
      for (const call of chosen.values()) if (descendants.has(call.parentCallId) && !descendants.has(call.id)) { descendants.add(call.id); changed = true; }
    }
    for (const key of chosen.keys()) if (!descendants.has(key)) chosen.delete(key);
  }
  const ledger = root.ledger;
  const capabilities = { ledger: !!ledger, activeTasks: typeof ledger?.listTasks === 'function',
    archivedTasks: typeof ledger?.listArchived === 'function', taskHistory: typeof ledger?.history === 'function',
    hostTriggerReply: false };
  async function readList(method, source) {
    if (typeof ledger?.[method] !== 'function') { note(source, 'UNAVAILABLE'); return []; }
    try {
      const result = await ledger[method]();
      if (!Array.isArray(result)) { note(source, 'INVALID_RESPONSE'); return []; }
      return result;
    } catch { note(source, 'READ_FAILED'); return []; }
  }
  const active = await readList('listTasks', 'ledger.active');
  const archived = await readList('listArchived', 'ledger.archive');
  const tasks = new Map();
  for (const item of [...archived, ...active]) {
    const task = item?.view ?? item;
    if (task?.id && (item.rootId === undefined || item.rootId === root.id)) tasks.set(task.id, task);
  }
  const callIds = new Set(chosen.keys());
  // A cooled call keeps its identity and links in the hot record. Load only
  // these exact call rows from their signed history packs, never the whole
  // archive, and never rehydrate them into the live runtime.
  let coldRows = new Map();
  if (typeof root.store?.readHistory === 'function') {
    try { coldRows = await root.store.readHistory([...callIds]); }
    catch { note('history.store', 'READ_FAILED'); }
  } else if (root.record?.history?.calls && [...callIds].some(id => Object.hasOwn(root.record.history.calls, id))) {
    note('history.store', 'UNAVAILABLE');
  }
  for (const row of coldRows.values()) for (const task of row.tasks ?? []) if (task?.id) tasks.set(task.id, task);
  // Instance membership is task-group routing, not call provenance. A reused
  // instance can have provisioning owned by a different human task even when
  // this selection contains its only call. Never infer call ownership from it.
  const ambiguous = new Set(registryCalls.filter(call => !callIds.has(call.id)).map(call => call.instanceId));
  if (group) for (const other of groups) if (other.id !== group.id) {
    for (const value of array(other.instanceIds)) ambiguous.add(value);
    for (const value of array(other.callIds)) {
      const call = getCall(value);
      if (call) ambiguous.add(call.instanceId);
    }
  }
  const fallbackInstances = new Set(group && !selected ? array(group.instanceIds).filter(value => !ambiguous.has(value)) : []);
  if (group && !selected) for (const value of array(group.instanceIds)) if (ambiguous.has(value))
    note('ledger.association', 'AMBIGUOUS_INSTANCE_MEMBERSHIP', value);
  const explicit = new Set([...chosen.values()].flatMap(call => [call.taskId, ...(call.assignments ?? []).map(item => item.taskId)]).filter(Boolean));
  const linked = task => {
    const context = task.definition?.context;
    if (context?.callId && !callIds.has(context.callId)) return false;
    return explicit.has(task.id) || callIds.has(context?.callId) ||
      (!context?.callId && fallbackInstances.has(context?.instanceId));
  };
  for (const taskId of explicit) if (!tasks.has(taskId)) note('ledger', 'MISSING_LINKED_TASK', taskId);
  const rounds = [];
  for (const task of tasks.values()) {
    if (!linked(task)) continue;
    let history = null;
    if (!capabilities.taskHistory) note('ledger.history', 'UNAVAILABLE', task.id);
    else try {
      const value = await ledger.history(task.id);
      if (!Array.isArray(value) || !value.length) note('ledger.history', 'MISSING_HISTORY', task.id);
      else history = value.map(item => pick(item, ['revision', 'hash', 'active', 'signed', 'signers']));
    } catch { note('ledger.history', 'READ_FAILED', task.id); }
    rounds.push({ ...ledgerView(task), history });
  }
  const relatedGroups = group ? [group] : groups.filter(task => array(task.callIds).some(value => callIds.has(value)));
  const calls = [...chosen.values()].map(call => ({ ...pick(call, CALL_KEYS),
    taskGroupIds: relatedGroups.filter(task => array(task.callIds).includes(call.id)).map(task => task.id),
    ledgerTaskIds: rounds.filter(task => explicitFor(call, task)).map(task => task.id) }));
  function explicitFor(call, task) {
    // Group-only instance provenance is not a call association.
    return [call.taskId, ...(call.assignments ?? []).map(item => item.taskId)].includes(task.id) || task.definition.context.callId === call.id;
  }
  const records = {};
  if (options.includeRecords !== false) {
    const fields = {
      interactions: ['id', 'callId', 'type', 'kind', 'from', 'to', 'createdAt', 'updatedAt', 'time', 'status', 'payload'],
      deliveries: ['id', 'callId', 'sessionId', 'state', 'createdAt', 'updatedAt', 'sentAt', 'confirmedAt', 'finishedAt', 'purpose'],
      requests: ['id', 'callId', 'from', 'to', 'type', 'reason', 'evidence', 'options', 'status', 'decision', 'note', 'createdAt', 'resolvedAt'],
    };
    const viewRecord = (kind, item) => ({ ...pick(item, fields[kind]),
      ...(kind === 'interactions' ? { header: pick(item.header, ['version', 'messageId', 'interactionId', 'kind', 'rootId', 'instanceId', 'callId', 'from', 'to', 'createdAt', 'parentInteractionId', 'causationId', 'deadline']) } : {}),
      assignment: pick(item.assignment, ['purpose', 'callId', 'instanceId', 'taskId', 'operation', 'position']) });
    const related = item => {
      const ids = [item.callId, item.assignment?.callId, item.header?.callId].filter(Boolean);
      return ids.length > 0 && ids.every(value => callIds.has(value)) &&
        (item.header?.rootId === undefined || item.header.rootId === root.id);
    };
    for (const [kind, keys] of Object.entries(fields)) records[kind] = array(root.record?.[kind])
      .filter(related).map(item => viewRecord(kind, item));
    // Restore the cold fields (payload, envelope, full task definitions) for
    // explicitly selected calls. The signed pack is read-only; merging never
    // changes the hot store or grants mutation authority.
    for (const row of coldRows.values()) for (const kind of Object.keys(fields)) {
      const identity = item => item?.id ?? item?.header?.interactionId ?? item?.header?.messageId;
      const byId = new Map(records[kind].map(item => [identity(item), item]));
      for (const item of row[kind] ?? []) if (identity(item) && related(item)) byId.set(identity(item), viewRecord(kind, item));
      records[kind] = [...byId.values()];
    }
  }
  note('host.history', 'TRIGGER_REPLY_NOT_CONNECTED');
  return { format: 'slot-agents/task-dossier', version: 1, audience: 'human', readOnly: true,
    identity: { rootId: root.id, taskId: taskId ?? null, callId: callId ?? null },
    tasks: relatedGroups.map(task => pick(task, TASK_KEYS)), calls, ledgerTasks: rounds, records,
    artifacts: { mode: 'references-only', backedUp: false, note: 'Artifacts are references, not backups; referenced content is not read or copied.' },
    capabilities, coverage: { complete: false, incomplete: true, businessRecordsComplete: errors.every(error => error.source === 'host.history'),
      hostHistory: 'not-connected', errors }, errors };
}

/** Pure text export: all business content is JSON inside an indented code block,
 * never HTML, executable links, or model instructions. No file/URL dereference. */
export function formatTaskDossierMarkdown(dossier) {
  const data = safe(dossier);
  return '# Task dossier (human read-only)\n\nArtifacts are references, not backups. Host trigger → reply history is not connected.\n\n' +
    JSON.stringify(data, null, 2).split('\n').map(line => `    ${line}`).join('\n') + '\n';
}

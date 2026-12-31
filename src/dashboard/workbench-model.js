// UI policies are deliberately narrower than same-root read access.
import { CALL_TERMINAL } from '../core/taxonomy.js';

export const terminalCall = status => CALL_TERMINAL.has(status);

// One user-facing phase per call. Raw protocol status and output acceptance are
// merged so the dashboard never asks a person to interpret two independent
// enums (for example "succeeded · 输出：待处理").
export const CALL_PHASES = Object.freeze({
  queued: { label: '排队中', tone: 'violet', lane: 'active' },
  working: { label: '进行中', tone: 'blue', lane: 'active' },
  reviewing: { label: '审阅中', tone: 'violet', lane: 'active' },
  cancelling: { label: '取消中', tone: 'amber', lane: 'active' },
  paused: { label: '已暂停', tone: 'amber', lane: 'active' },
  accepting: { label: '待验收', tone: 'amber', lane: 'accept' },
  done: { label: '已完成', tone: 'green', lane: 'done' },
  rejected: { label: '输出已拒绝', tone: 'red', lane: 'error' },
  failed: { label: '失败', tone: 'red', lane: 'error' },
  uncertain: { label: '结果不确定', tone: 'red', lane: 'error' },
  cancelled: { label: '已取消', tone: 'gray', lane: 'done' },
  unknown: { label: '未知', tone: 'gray', lane: 'done' },
});
export function callPhase(item) {
  const status = item?.status;
  if (status === 'paused') return 'paused';
  if (status === 'cancel-requested') return 'cancelling';
  if (status === 'queued') return 'queued';
  if (status === 'validating') return 'reviewing';
  if (['running', 'waiting-request'].includes(status)) return 'working';
  if (status === 'succeeded') {
    if (item.acceptance === 'accepted') return 'done';
    if (item.acceptance === 'rejected') return 'rejected';
    return 'accepting';
  }
  if (status === 'failed') return 'failed';
  if (status === 'indeterminate') return 'uncertain';
  if (status === 'cancelled') return 'cancelled';
  return 'unknown';
}
export const callPhaseMeta = item => CALL_PHASES[callPhase(item)] ?? CALL_PHASES.unknown;
export const CALL_LANES = Object.freeze([
  { id: 'active', title: '进行中', tone: 'blue', empty: '没有进行中的调用' },
  { id: 'accept', title: '待验收', tone: 'amber', empty: '没有等待验收的输出' },
  { id: 'error', title: '异常', tone: 'red', empty: '没有失败或不确定的调用' },
  { id: 'done', title: '已结束', tone: 'gray', empty: '还没有结束的调用' },
]);
export const callLane = item => callPhaseMeta(item).lane;
export function groupCallsByLane(calls = []) {
  const groups = new Map();
  for (const call of calls) { const lane = callLane(call); groups.set(lane, [...(groups.get(lane) ?? []), call]); }
  return groups;
}
// A compact, human-first reading of the root: how much is running, what waits
// for a person, and what is broken. Counts never replace the detailed lists.
export function operationalSummary(state = {}) {
  const calls = state.calls ?? [];
  const active = calls.filter(item => !terminalCall(item.status));
  const queued = calls.filter(item => item.status === 'queued');
  const awaiting = calls.filter(item => callPhase(item) === 'accepting');
  const exceptional = calls.filter(item => ['failed', 'uncertain', 'rejected'].includes(callPhase(item)));
  const requests = (state.requests ?? []).filter(item => canResolve(item, state.rootId, calls, state.sessions));
  const stalled = (state.supervision ?? []).filter(item => item.stall).length;
  const anomalies = exceptional.length + stalled;
  return { active, queued, awaiting, exceptional, requests, stalled, anomalies };
}
export const SESSION_STATE_TONES = Object.freeze({
  working: 'blue', draining: 'amber', queued: 'violet', ready: 'green',
  blocked: 'amber', offline: 'gray', unknown: 'gray',
});
export const sessionStateTone = state => SESSION_STATE_TONES[state] ?? 'gray';
// A user task is the human-facing unit. Call rows are an internal decomposition:
// people confirm/archive the task; they do not operate individual calls.
export const TASK_PHASES = Object.freeze({
  queued: { label: '待派发', tone: 'gray', lane: 'working' },
  waiting: { label: '排队中', tone: 'violet', lane: 'working' },
  working: { label: '进行中', tone: 'blue', lane: 'working' },
  paused: { label: '已暂停', tone: 'amber', lane: 'working' },
  confirm: { label: '已收尾', tone: 'gray', lane: 'recent' },
  cancelled: { label: '已中止', tone: 'gray', lane: 'cancelled' },
  archived: { label: '已归档', tone: 'gray', lane: 'archived' },
});
export const taskPaused = task => Boolean(task?.paused || task?.control?.pausedAt);
export const taskCancelled = task => Boolean(task?.cancelled || task?.control?.cancelledAt);
export function taskCalls(task, calls = []) {
  const ids = new Set(task?.callIds ?? []);
  return ids.size ? calls.filter(call => ids.has(call.id)) : [];
}
export function taskPhase(task, calls = []) {
  if (!task) return 'queued';
  if (task.state === 'archived') return 'archived';
  if (taskCancelled(task)) return 'cancelled';
  if (taskPaused(task)) return 'paused';
  const own = taskCalls(task, calls);
  if (task.finished === false && !task.provisional && own.every(call => terminalCall(call.status))) return 'working';
  if (!own.length) return task.provisional === true ? 'queued' : 'confirm';
  if (own.every(call => call.status === 'queued')) return 'waiting';
  return own.some(call => !terminalCall(call.status)) ? 'working' : 'confirm';
}
export function taskHasAnomaly(task, calls = []) {
  return taskCalls(task, calls).some(call => ['failed', 'uncertain', 'rejected'].includes(callPhase(call)));
}
export function taskSummary(task, calls = []) {
  const own = taskCalls(task, calls);
  return {
    total: own.length,
    queued: own.filter(call => call.status === 'queued').length,
    running: own.filter(call => !terminalCall(call.status) && call.status !== 'queued').length,
    succeeded: own.filter(call => call.status === 'succeeded').length,
    failed: own.filter(call => ['failed', 'indeterminate'].includes(call.status)).length,
    awaiting: own.filter(call => call.status === 'succeeded' && call.acceptance === 'pending').length,
  };
}
// Display-only blockers that mirror the runtime archive prerequisites we can
// see; the server preview remains authoritative (it also checks queries and
// queued Coordinator messages).
export function taskConfirmBlockers(task, state = {}) {
  if (task?.state !== 'active') return ['任务已不在活动状态'];
  const own = taskCalls(task, state.calls);
  // A dispatched service task (Secretary/Clerk) or a create-only task has no
  // module call; that is not a blocker. The server preview still checks pending
  // service queries, deliveries and requests.
  if (!own.length) return [];
  if (own.some(call => !terminalCall(call.status))) return ['内部调用仍在进行'];
  const callIds = new Set(own.map(call => call.id));
  const instances = new Set(task.instanceIds ?? []);
  if ((state.deliveries ?? []).some(delivery => callIds.has(delivery.callId) ||
    instances.has(delivery.instanceId) || instances.has(delivery.targetInstanceId))) return ['仍有未落定投递'];
  if ((state.requests ?? []).some(request => request.status === 'open' && callIds.has(request.assignment?.callId))) return ['仍有待处理请求'];
  return [];
}
export function taskConfirmable(task, state = {}) {
  return taskPhase(task, state.calls) === 'confirm' && taskConfirmBlockers(task, state).length === 0;
}
/** Archive is available to paused/cancelled tasks too, once the same visible
 * call/delivery/request blockers are clear. The server preview stays authoritative. */
export function taskArchivable(task, state = {}) {
  return Boolean(task) && task.state !== 'archived' && taskConfirmBlockers(task, state).length === 0;
}
export function taskLabel(task, calls = []) {
  if (task?.title) return task.title;
  const own = taskCalls(task, calls);
  // Keep the task label stable as follow-up calls are appended: the earliest
  // internal objective is the closest human-readable identity without copying
  // the user's original request into the dashboard projection.
  return own[0]?.objective ?? '';
}

// A topic groups cards for display only. Keep the original task rows unchanged:
// a preference, archive, confirmation or detail lookup always targets one ID.
export function taskWorkspace(tasks = [], calls = []) {
  const byCall = new Map(calls.map(call => [call.id, call]));
  const byTask = new Map(), topics = new Map(), history = [], visible = [];
  const lanes = { attention: [], working: [], recent: [] };
  let anomalies = 0;
  for (const task of tasks) {
    const own = (task.callIds ?? []).map(id => byCall.get(id)).filter(Boolean);
    const phase = taskPhase(task, own), anomaly = taskHasAnomaly(task, own);
    const attention = task.attention || anomaly || phase === 'paused';
    const historical = task.state === 'archived' || (task.memory === 'cold' && !attention && !task.pinned && task.finished !== false);
    const lane = historical ? 'history' : attention ? 'attention'
      : phase === 'confirm' || (phase === 'cancelled' && task.finished !== false) ? 'recent' : 'working';
    const topicId = task.topicId || task.id;
    const entry = { task, lane, own, phase, topicId, label: taskLabel(task, own), anomaly,
      time: task.lastActivityAt ?? task.archivedAt ?? task.createdAt ?? 0 };
    byTask.set(task.id, entry);
    if (!topics.has(topicId)) topics.set(topicId, { id: topicId, entries: [], time: 0, pinned: false, count: 0 });
    const topic = topics.get(topicId);
    topic.count++;
    if (task.id === topicId) topic.provisional = Boolean(task.provisional);
    topic.time = Math.max(topic.time, entry.time);
    if (historical) history.push(task);
    else {
      visible.push(task);
      topic.entries.push(entry);
      if (task.pinned) topic.pinned = true;
      if (anomaly) anomalies++;
    }
  }
  const order = { attention: 0, working: 1, recent: 2 };
  const sorted = [...topics.values()].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.time - a.time);
  for (const topic of sorted) {
    topic.entries.sort((a, b) => order[a.lane] - order[b.lane] || Number(!!b.task.pinned) - Number(!!a.task.pinned) || b.time - a.time);
    const first = topic.entries[0];
    const anchor = byTask.get(topic.id);
    topic.label = (anchor?.topicId === topic.id && anchor.label) || first?.label || topic.id;
    if (first) lanes[first.lane].push(topic);
  }
  const byTime = (a, b) => byTask.get(b.id).time - byTask.get(a.id).time;
  const workingCount = sorted.filter(topic => topic.entries.some(entry => entry.lane === 'working')).length;
  return { byTask, topics: sorted, lanes, workingCount, anomalies, visible: visible.sort(byTime), history: history.sort(byTime) };
}

export function searchTaskHistory(workspace, text) {
  const terms = text.trim().toLowerCase().split(/\s+/);
  if (!terms[0]) return workspace.history;
  return [...workspace.byTask.values()].filter(({ task, label, own, topicId }) => {
    const content = [task.id, topicId, label, workspace.byTask.get(topicId)?.label, ...(task.callIds ?? []),
      ...(task.instanceIds ?? []), ...own.flatMap(call => [call.objective, call.delivery?.summary, ...(call.delivery?.artifacts ?? [])])]
      .filter(Boolean).join('\n').toLowerCase();
    return terms.every(term => content.includes(term));
  }).sort((a, b) => b.time - a.time).map(entry => entry.task);
}
export function instanceTone(status) {
  if (status === 'busy') return 'blue';
  if (status === 'idle') return 'green';
  if (status === 'creating') return 'violet';
  return 'gray';
}
export const owned = (item, rootId) => Boolean(rootId && item?.ownerId === rootId);
export const canPause = (item, rootId) => owned(item, rootId) && ['running', 'waiting-request'].includes(item.status);
export const canResume = (item, rootId) => owned(item, rootId) && item.status === 'paused';
export const canRetry = (item, rootId) => owned(item, rootId) && item.status === 'creating' && item.canRetryInstantiation === true;
export function canResolve(item, rootId, calls = [], sessions = []) {
  // Server verifies live sender and assignment in addition to recipient scope.
  return item.to === rootId && item.status === 'open' && item.canResolve === true;
}
export function filterCalls(calls, query, status) {
  const search = query.trim().toLowerCase();
  return calls.filter(item => (status === 'all' || item.status === status)
    && (!search || [item.id, item.objective, item.instanceId, item.ownerId, item.acceptance].some(value => String(value ?? '').toLowerCase().includes(search))));
}
export function instanceForest(instances) {
  const known = new Map(instances.map(item => [item.id, item]));
  const children = new Map(), roots = [];
  for (const item of instances) {
    if (!item.ownerGroupId || !known.has(item.ownerGroupId) || item.ownerGroupId === item.id) roots.push(item);
    else children.set(item.ownerGroupId, [...(children.get(item.ownerGroupId) ?? []), item]);
  }
  const seen = new Set();
  const visit = item => {
    if (seen.has(item.id)) return null;
    seen.add(item.id);
    return { item, children: (children.get(item.id) ?? []).map(visit).filter(Boolean) };
  };
  const forest = roots.map(visit).filter(Boolean);
  // Corrupt/missing ownership must never hide objects or recurse forever.
  for (const item of instances) if (!seen.has(item.id)) forest.push(visit(item));
  return forest;
}
export function contextLabel(usage) {
  if (usage == null || usage.known === false) return '上下文用量：未知';
  if (typeof usage === 'number' && Number.isFinite(usage)) return `上下文用量：${usage}%`;
  if (Number.isFinite(usage.percent)) return `上下文用量：${usage.percent}%`;
  if (Number.isFinite(usage.used) && Number.isFinite(usage.limit)) return `上下文用量：${usage.used}/${usage.limit}`;
  return '上下文用量：未知';
}

// One root-local state request at a time. Invalidation prevents a slow read from
// replacing a post-action snapshot, even when the transport ignores abort.
export function createStateLoader(fetchState, commit) {
  let epoch = 0, pending = null, controller = null, closed = false;
  return {
    invalidate() { epoch++; controller?.abort(); pending = null; },
    cancel() { closed = true; epoch++; controller?.abort(); pending = null; },
    load() {
      if (closed) return Promise.resolve();
      if (pending) return pending;
      const ticket = ++epoch;
      controller = new AbortController();
      const signal = controller.signal;
      const operation = Promise.resolve().then(() => fetchState(signal)).then(value => {
        if (!closed && ticket === epoch) commit(value);
        return value;
      }).finally(() => { if (ticket === epoch) pending = null; });
      pending = operation;
      return operation;
    },
  };
}

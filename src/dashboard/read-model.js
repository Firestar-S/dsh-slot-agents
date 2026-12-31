import { clone } from '../store/canonical.js';
import { deliveryView } from '../runtime/delivery-view.js';
import { parallelReadView } from '../runtime/parallel-read.js';
import { inspectRecovery } from '../runtime/module-recovery.js';
import { workIssues } from '../runtime/work-issues.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';


const pick = (value, keys) => Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, clone(value[key])]));
const assignment = value => pick(value, ['purpose', 'callId', 'instanceId', 'taskId', 'queryId', 'operation', 'targetInstanceId', 'targetCallId']);

// Optional Host telemetry must never turn an otherwise readable root into an error
// (or leave the HTTP request waiting indefinitely). Never copy projection extras.
async function contextUsage(runtime, id) {
  if (typeof runtime.adapter?.contextUsage !== 'function') return null;
  let timer;
  try {
    const value = await Promise.race([
      Promise.resolve().then(() => runtime.adapter.contextUsage(id)),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), 250); }),
    ]);
    if (!value || !Number.isFinite(value.usedTokens) || value.usedTokens < 0 || !Number.isFinite(value.contextWindow) || value.contextWindow <= 0) return null;
    return { usedTokens: value.usedTokens, contextWindow: value.contextWindow,
      percent: Math.min(100, Math.max(0, Math.round(value.usedTokens / value.contextWindow * 100))) };
  } catch { return null; }
  finally { clearTimeout(timer); }
}

const callBlocked = status => status === 'paused' || status === 'cancel-requested';

/** One human-facing state per role session.
 *
 * `busy` and `available` were two booleans describing overlapping facts; a
 * session could read "忙碌：否 · 可用：否" (historical or paused) or
 * "忙碌：未知 · 可用：否" without telling a person why. This single enum keeps
 * the operational distinctions the dashboard actually renders, in priority
 * order, and returns a short reason for the tooltip.
 */
export function sessionState({ live, hostStatus, runtimeBusy, pendingDeliveries, callStatus, rootEnabled, rootPaused }) {
  if (!live) return { sessionState: 'offline', stateReason: '非在线会话：仅保留历史引用' };
  const working = runtimeBusy === true || (hostStatus !== null && hostStatus !== 'idle');
  const rootBlocked = rootEnabled === false || rootPaused === true;
  const pausedCall = callBlocked(callStatus);
  if (working) {
    if (rootBlocked) return { sessionState: 'draining', stateReason: rootPaused === true ? '根已暂停，等待当前回合收敛' : '根已禁用，等待当前回合收敛' };
    if (pausedCall) return { sessionState: 'draining', stateReason: callStatus === 'paused' ? '所属调用已暂停，等待当前回合收敛' : '所属调用正在取消，等待当前回合收敛' };
    return { sessionState: 'working', stateReason: '正在处理当前交接' };
  }
  if (rootBlocked) return { sessionState: 'blocked', stateReason: rootPaused === true ? '根已暂停，暂停期间不会接收新交接' : '根已禁用，不会接收新交接' };
  if (pausedCall) return { sessionState: 'blocked', stateReason: callStatus === 'paused' ? '所属调用已暂停' : '所属调用正在取消' };
  if (pendingDeliveries > 0) return { sessionState: 'queued', stateReason: `有 ${pendingDeliveries} 个排队或待确认的投递，等待角色接收` };
  if (hostStatus === null) return { sessionState: 'unknown', stateReason: '宿主状态不可用' };
  return { sessionState: 'ready', stateReason: '在线空闲，可立即接收交接' };
}

/** Human-only read projection, not a role authorization or model-context surface.
 * Deliberate allowlists exclude prompts, signed assignment tokens, envelopes,
 * tool outputs, transcripts, package definitions and arbitrary record additions.
 */
export async function dashboardReadModel(ctx, runtime, root) {
  const status = runtime.status(root.id);
  const record = root.record;
  let issues;
  try {
    issues = status.paused ? inspectRecovery({ ...root, members: runtime.members }).issues
      : workIssues(root.id, record, null, status.supervision);
  } catch {
    issues = [{ kind: 'unknown', owner: '管理员', title: '无法读取完整恢复依据', next: '保留现场并刷新检查。确认工作状态前不要重复派发。' }];
  }
  const taskRows = status.tasks ?? [];
  // Enrich this snapshot by ID only. Topic membership is a display preference,
  // never a source of ownership, controls, or access to another task's output.
  const cards = new Map([...(root.context?.active?.() ?? []), ...(root.context?.history?.() ?? [])]
    .map(card => [card.id, card]));
  const recordsById = new Map((record.moduleCalls ?? []).map(call => [call.id, call]));
  const queueByCall = new Map();
  for (const instance of status.instances ?? []) {
    for (const [index, id] of (instance.queuedCallIds ?? []).entries()) {
      queueByCall.set(id, { instanceId: instance.id, position: index + 1 });
    }
  }
  // Use the same task snapshot for membership and queue holds. Archived owners
  // remain visible, but only a live, unblocked owner can release a shared call.
  const ownersByCall = new Map();
  for (const task of taskRows) {
    for (const id of new Set(task.callIds ?? [])) {
      if (!ownersByCall.has(id)) ownersByCall.set(id, []);
      ownersByCall.get(id).push(task);
    }
  }
  const heldCallIds = new Set();
  const calls = (status.calls ?? []).map(summary => {
    const call = recordsById.get(summary.id) ?? summary;
    const parallelRead = parallelReadView(record, call);
    const queue = queueByCall.get(summary.id);
    const owners = ownersByCall.get(summary.id) ?? [];
    if (summary.status === 'queued') {
      const active = owners.filter(task => task.state !== 'archived');
      if (active.length && active.every(task => task.control?.pausedAt || task.control?.cancelledAt)) heldCallIds.add(summary.id);
    }
    return { ...pick(summary, ['id', 'instanceId', 'ownerId', 'parentCallId', 'objective', 'status', 'acceptance', 'stall', 'queuedAt']),
      ...pick(call, ['taskId', 'createdAt', 'updatedAt', 'finishedAt']),
      ...(parallelRead ? { parallelRead } : {}),
      ...(call.result || call.previews?.length ? { delivery: deliveryView(call) } : {}),
      queuePosition: queue && queue.instanceId === summary.instanceId ? queue.position : null,
      taskGroupIds: owners.map(task => task.id) };
  });
  const activeCalls = new Set(calls.filter(call => !CALL_TERMINAL.has(call.status)).map(call => call.id));
  const callById = new Map(calls.map(call => [call.id, call]));
  const deliveries = (record.deliveries ?? []).filter(delivery => DELIVERY_PENDING.has(delivery.state))
    .map(({ id, sessionId, state, callId, assignment: a, envelope }) => ({ id, sessionId, state, callId: callId ?? null,
      instanceId: a?.instanceId ?? null, targetInstanceId: a?.targetInstanceId ?? null,
      queryId: a?.queryId ?? null, purpose: a?.purpose ?? null, interactionId: envelope?.header?.interactionId ?? null,
      canAbandon: !callId || !activeCalls.has(callId) }));
  const pendingBySession = new Map(), pendingInstances = new Set();
  for (const delivery of deliveries) {
    pendingBySession.set(delivery.sessionId, (pendingBySession.get(delivery.sessionId) ?? 0) + 1);
    if (delivery.instanceId) pendingInstances.add(delivery.instanceId);
    if (delivery.targetInstanceId) pendingInstances.add(delivery.targetInstanceId);
  }
  const descriptors = new Map();
  // Keep historical IDs, including delivery references retained after runtime
  // drops a terminal worker. A durable descriptor alone never proves liveness.
  for (const session of [...(status.sessions ?? []), ...(record.sessions ?? [])]) descriptors.set(session.id, session);
  for (const delivery of record.deliveries ?? []) if (!descriptors.has(delivery.sessionId)) descriptors.set(delivery.sessionId,
    { id: delivery.sessionId, instanceId: delivery.assignment?.instanceId ?? null, callId: delivery.callId ?? null });
  descriptors.set(root.id, { id: root.id, role: 'Coordinator', instanceId: null });
  const sessions = [...descriptors.values()].map(descriptor => {
    const member = descriptor.id === root.id ? root.coordinator : runtime.members?.get(descriptor.id);
    const agent = member?.row?.agent;
    const live = !!agent && (descriptor.id === root.id || member.rootId === root.id) && ctx.agents.get(descriptor.id) === agent && !member.row.disposed;
    const hostStatus = live && typeof agent.status === 'string' ? agent.status : null;
    const pendingDeliveries = pendingBySession.get(descriptor.id) ?? 0;
    const queued = pendingDeliveries > 0;
    const runtimeBusy = !!(member?.busy || member?.assignment);
    const busy = live ? !!(runtimeBusy || queued || (hostStatus !== null && hostStatus !== 'idle')) : null;
    const callStatus = callById.get(descriptor.callId ?? member?.assignment?.callId)?.status ?? null;
    const repeatedFailure = live && !status.paused && !status.userPaused && status.enabled && ['running', 'validating'].includes(callStatus)
      ? root.monitor?.repeatedFailures?.warning(member) : null;
    return { ...pick(descriptor, ['id', 'role', 'instanceId', 'ownerId', 'position', 'displayName', 'callId']), role: descriptor.role ?? null,
      ...(repeatedFailure ? { repeatedFailure: pick(repeatedFailure, ['tool', 'period', 'repeats']) } : {}),
      live, historical: !live, status: hostStatus, busy, available: live && hostStatus === 'idle' && busy === false,
      ...sessionState({ live, hostStatus, runtimeBusy, pendingDeliveries, callStatus,
        rootEnabled: status.enabled, rootPaused: status.paused }),
      assignment: live && member.assignment ? assignment(member.assignment) : null,
      contextUsage: null };
  });
  // Keep the captured status consistent and bound Host projection queries per read.
  const liveSessions = sessions.filter(session => session.live);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(liveSessions.length, 4) }, async () => {
    while (cursor < liveSessions.length) {
      const session = liveSessions[cursor++];
      session.contextUsage = await contextUsage(runtime, session.id);
    }
  }));
  const taskView = task => ({
    ...pick(task, ['id', 'state', 'createdAt', 'archivedAt', 'provisional', 'callIds', 'instanceIds']),
    ...pick(cards.get(task.id) ?? task, ['memory', 'attention', 'finished', 'title', 'topicId', 'lastActivityAt', 'pinned']),
    paused: Boolean(task.control?.pausedAt), cancelled: Boolean(task.control?.cancelledAt),
    pausedAt: task.control?.pausedAt ?? null, pausedBy: task.control?.pausedBy ?? null, pauseReason: task.control?.pauseReason ?? null,
    cancelledAt: task.control?.cancelledAt ?? null, cancelledBy: task.control?.cancelledBy ?? null, cancelReason: task.control?.cancelReason ?? null,
    heldCallIds: (task.callIds ?? []).filter(id => heldCallIds.has(id)),
  });
  return { ...pick(status, ['rootId', 'version', 'enabled', 'paused', 'pauseReason', 'userPaused']),
    issues, deferredWorkers: [...(root.deferredWorkers ?? [])], tasks: taskRows.map(taskView),
    instances: (status.instances ?? []).map(instance => ({ ...pick(instance, ['id', 'alias', 'ownerId', 'ownerGroupId', 'status', 'activeCallIds', 'queuedCallIds']),
      canRetryInstantiation: status.enabled === true && status.paused !== true && instance.ownerId === root.id && instance.status === 'creating' && !!runtime.members?.get(record.rootProvisionerId) &&
        !pendingInstances.has(instance.id) })),
    calls, sessions,
    supervision: (status.supervision ?? []).map(item => pick(item, ['callId', 'tokens', 'requests', 'toolCalls', 'failures', 'advisory', 'stall', 'lastObservedAt', 'automaticCancellation', 'incomplete', 'reason'])),
    requests: (record.requests ?? []).map(request => {
      const recipient = runtime.members?.get(request.from);
      const call = request.assignment?.callId ? callById.get(request.assignment.callId) : null;
      return { ...pick(request, ['id', 'from', 'to', 'type', 'reason', 'evidence', 'options', 'status', 'decision', 'note']), assignment: assignment(request.assignment),
        ...(request.type === 'plan-revision-budget' && request.planRevision ? { planRevision: pick(request.planRevision, ['taskId', 'atRevision']) } : {}),
        canResolve: status.enabled === true && status.paused !== true && request.to === root.id && request.status === 'open' && recipient?.rootId === root.id &&
          (!request.assignment?.callId || (!!call && !CALL_TERMINAL.has(call.status) && call.status !== 'cancel-requested')) };
    }),
    deliveries };
}

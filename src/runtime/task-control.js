import { clone, sha256 } from '../store/canonical.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';


const nonQueuedActive = new Set(['validating', 'running', 'waiting-request', 'paused', 'cancel-requested']);
const MAX_REASON = 2000;
const failure = (message, status = 400) => { const error = new Error(message); error.status = status; return error; };
const taskPaused = task => Boolean(task?.control?.pausedAt);
const taskCancelled = task => Boolean(task?.control?.cancelledAt);
const openTask = task => task && task.state !== 'archived';
const reasonOf = value => typeof value === 'string' ? value.trim().slice(0, MAX_REASON) : '';

function assertHuman(runtime, root, actor) {
  if (!actor || actor !== root.agent || runtime.ctx?.agents?.get?.(root.id) !== actor) throw failure('Exact human-owned live Coordinator required');
}
function taskFor(root, taskId) {
  if (typeof taskId !== 'string' || !taskId.trim()) throw failure('taskId required');
  const task = root.context?.state?.tasks?.find(item => item.id === taskId);
  if (!task) throw failure('Unknown task in this root');
  return task;
}
function ensureControl(task) {
  task.control ??= { pausedAt: null, pauseReason: null, pausedBy: null, cancelledAt: null, cancelReason: null, cancelledBy: null };
  task.lifecycle ??= [];
}
function lifecycle(task, action, actor, reason, details = {}) {
  task.lifecycle ??= [];
  task.lifecycle.push({ action, at: Date.now(), actor: actor?.id ?? null, ...(reason ? { reason } : {}), ...details });
  if (task.lifecycle.length > 100) task.lifecycle.splice(0, task.lifecycle.length - 100);
}
/** All calls attributed to a task, including nested descendants of its calls. */
function callsForTask(root, task) {
  const ids = new Set(task.callIds ?? []);
  for (let changed = true; changed;) {
    changed = false;
    for (const call of root.record?.moduleCalls ?? []) {
      if (call.parentCallId && ids.has(call.parentCallId) && !ids.has(call.id)) { ids.add(call.id); changed = true; }
    }
  }
  return (root.record?.moduleCalls ?? []).filter(call => ids.has(call.id));
}
function ownersOf(root, call) {
  try { return (root.context?.forCall?.(call.id) ?? []).filter(id => root.context.state.tasks.some(task => task.id === id)); }
  catch { return []; }
}
function callView(root, call) {
  return { id: call.id, instanceId: call.instanceId ?? null, status: call.status, acceptance: call.acceptance ?? null,
    owners: ownersOf(root, call) };
}
/** A queued call is held only when every owning task is paused or cancelled.
 * One active owner keeps shared work eligible, matching the task control rule. */
export function callHeld(root, call) {
  const owners = ownersOf(root, call).map(id => root.context.task(id)).filter(openTask);
  if (!owners.length) return false;
  return owners.every(task => taskPaused(task) || taskCancelled(task));
}
/** New dispatch is blocked only when no owning task can still accept work.
 * A shared call with at least one active (not paused/cancelled) owner proceeds. */
export function taskDispatchBlocked(root, taskIds = []) {
  const tasks = [...new Set(taskIds)].map(id => { try { return root.context.task(id); } catch { return null; } }).filter(openTask);
  if (!tasks.length) return null;
  if (tasks.some(task => !taskPaused(task) && !taskCancelled(task))) return null;
  const cancelled = tasks.find(taskCancelled);
  return cancelled ? { kind: 'cancelled', taskId: cancelled.id } : { kind: 'paused', taskId: tasks[0].id };
}
function taskView(root, task) {
  const calls = callsForTask(root, task);
  const queued = calls.filter(call => call.status === 'queued');
  return {
    taskId: task.id, state: task.state,
    paused: taskPaused(task), cancelled: taskCancelled(task),
    pausedAt: task.control?.pausedAt ?? null, pauseReason: task.control?.pauseReason ?? null, pausedBy: task.control?.pausedBy ?? null,
    cancelledAt: task.control?.cancelledAt ?? null, cancelReason: task.control?.cancelReason ?? null, cancelledBy: task.control?.cancelledBy ?? null,
    calls: calls.length, queued: queued.length, inFlight: calls.filter(call => nonQueuedActive.has(call.status)).length,
    held: queued.filter(call => callHeld(root, call)).length,
  };
}

export async function pauseTask(runtime, rootId, { taskId, reason } = {}, actor) {
  return runtime.serial(rootId, async () => {
    const root = runtime.root(rootId); assertHuman(runtime, root, actor);
    const task = taskFor(root, taskId);
    if (task.state === 'archived') throw failure('Task is already archived', 409);
    if (taskCancelled(task)) throw failure('Task is already cancelled', 409);
    if (taskPaused(task)) return { ...taskView(root, task), alreadyPaused: true };
    ensureControl(task);
    task.control.pausedAt = Date.now(); task.control.pauseReason = reasonOf(reason) || null; task.control.pausedBy = actor.id;
    lifecycle(task, 'paused', actor, task.control.pauseReason);
    await runtime.save(root);
    return { ...taskView(root, task), alreadyPaused: false };
  });
}

export async function resumeTask(runtime, rootId, { taskId } = {}, actor) {
  return runtime.serial(rootId, async () => {
    const root = runtime.root(rootId); assertHuman(runtime, root, actor);
    const task = taskFor(root, taskId);
    if (task.state === 'archived') throw failure('Task is already archived', 409);
    if (taskCancelled(task)) throw failure('Task is already cancelled', 409);
    if (!taskPaused(task)) return { ...taskView(root, task), alreadyResumed: true };
    ensureControl(task);
    task.control.pausedAt = null; task.control.pauseReason = null; task.control.pausedBy = null;
    lifecycle(task, 'resumed', actor);
    await runtime.save(root);
    return { ...taskView(root, task), alreadyResumed: false };
  });
}

function buildCancelPlan(root, task) {
  const calls = callsForTask(root, task);
  const cancelable = [], shared = [], inFlight = [], unchanged = [];
  for (const call of calls) {
    const item = callView(root, call);
    if (call.status === 'queued') {
      const otherActiveOwner = item.owners.some(id => id !== task.id && (() => { const owner = root.context.task(id); return owner && owner.state !== 'archived' && !taskCancelled(owner); })());
      if (otherActiveOwner) shared.push(item);
      else cancelable.push(item);
    } else if (CALL_TERMINAL.has(call.status)) unchanged.push(item);
    else inFlight.push(item);
  }
  const plan = { taskId: task.id, control: clone(task.control ?? {}), calls: calls.map(call => ({ ...callView(root, call) })),
    classification: { cancelable: cancelable.map(item => item.id), shared: shared.map(item => item.id),
      inFlight: inFlight.map(item => item.id), unchanged: unchanged.map(item => item.id) } };
  return { calls, cancelable, shared, inFlight, unchanged, fingerprint: sha256(plan) };
}

export async function previewCancel(runtime, rootId, { taskId } = {}, actor) {
  const root = runtime.root(rootId); assertHuman(runtime, root, actor);
  const task = taskFor(root, taskId);
  if (task.state === 'archived') throw failure('Task is already archived', 409);
  if (taskCancelled(task)) return { ...taskView(root, task), alreadyCancelled: true, fingerprint: sha256({ taskId: task.id, cancelled: true }),
    cancelable: [], shared: [], inFlight: [], unchanged: [] };
  const plan = buildCancelPlan(root, task);
  return { ...taskView(root, task), alreadyCancelled: false, fingerprint: plan.fingerprint,
    cancelable: plan.cancelable, shared: plan.shared, inFlight: plan.inFlight, unchanged: plan.unchanged };
}

export async function cancelTask(runtime, rootId, { taskId, expectedHash, reason } = {}, actor) {
  return runtime.serial(rootId, async () => {
    const root = runtime.root(rootId); assertHuman(runtime, root, actor);
    const task = taskFor(root, taskId);
    if (task.state === 'archived') throw failure('Task is already archived', 409);
    if (taskCancelled(task)) return { ...taskView(root, task), alreadyCancelled: true, cancelledCallIds: [], preservedCallIds: [], inFlightCallIds: [] };
    if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw failure('Exact cancel preview fingerprint required');
    const plan = buildCancelPlan(root, task);
    if (plan.fingerprint !== expectedHash) throw failure('Cancel preview is stale; preview again', 409);
    // Validate every queued call before mutating the queue so a stale preview
    // cannot leave a partially cancelled task.
    for (const item of plan.cancelable) {
      const call = root.registry.callRecord(item.id);
      if (call.status !== 'queued') throw failure('Cancel preview is stale; a queued call changed state', 409);
    }
    ensureControl(task);
    task.control.pausedAt = null; task.control.pauseReason = null; task.control.pausedBy = null;
    task.control.cancelledAt = Date.now(); task.control.cancelReason = reasonOf(reason) || null; task.control.cancelledBy = actor.id;
    lifecycle(task, 'cancelled', actor, task.control.cancelReason, { cancelledCallIds: plan.cancelable.map(item => item.id) });
    const cancelledCallIds = [];
    for (const item of plan.cancelable) {
      try {
        const call = root.registry.callRecord(item.id);
        if (typeof runtime.cancelCall === 'function') {
          // Reuse the normal queued-call path so the internal ledger task and
          // any parent notice are settled, not just the queue entry.
          const owner = call.ownerId === root.id ? root.coordinator : { id: call.ownerId, role: 'Supervisor' };
          await runtime.cancelCall(root, owner, item.id, reasonOf(reason) || 'Task cancelled by user', { drain: false });
        } else {
          root.registry.cancelQueued(item.id, call.ownerId, reasonOf(reason) || 'Task cancelled by user');
          const ledgerTask = call.taskId && typeof root.ledger?.listTasks === 'function' ? root.ledger.listTasks().find(task => task.id === call.taskId) : null;
          if (ledgerTask && !['completed', 'cancelled', 'archived'].includes(ledgerTask.status) && typeof root.ledger?.cancelTask === 'function') {
            await root.ledger.cancelTask(ledgerTask.id, { reason: reasonOf(reason) || 'Task cancelled by user', actorId: call.ownerId });
          }
        }
        cancelledCallIds.push(item.id);
      } catch (error) { throw failure(`Cancel failed for ${item.id}: ${error.message}`, 409); }
    }
    await runtime.save(root);
    return { ...taskView(root, task), alreadyCancelled: false, cancelledCallIds,
      preservedCallIds: plan.shared.map(item => item.id), inFlightCallIds: plan.inFlight.map(item => item.id) };
  });
}

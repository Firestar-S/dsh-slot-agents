import { clone, sha256 } from '../store/canonical.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';

function assertIdle(root) {
  if (root.agent.status !== 'idle') { const error = new Error('Wait for Coordinator to become idle before archiving'); error.status = 409; throw error; }
}
function blockers(root, context, task) {
  const calls = root.record.moduleCalls.filter(call => task.callIds.includes(call.id));
  if ([...(root.record.notifications ?? []), ...(root.store?.record?.notifications ?? [])].some(item => item.state === 'pending' && task.callIds.includes(item.callId))) throw new Error('Task still has a pending result notification');
  if (calls.some(call => !CALL_TERMINAL.has(call.status))) throw new Error('Stop or cancel in-flight calls before archiving; the user alone decides completion');
  if (root.record.deliveries.some(delivery => DELIVERY_PENDING.has(delivery.state) && (task.callIds.includes(delivery.callId) || task.instanceIds.includes(delivery.assignment?.instanceId)))) throw new Error('Task still has unsettled deliveries');
  if ((root.record.queries ?? []).some(query => query.taskIds?.includes(task.id) && !['completed', 'failed'].includes(query.status))) throw new Error('Task has a pending Clerk query');
  if (root.record.requests.some(request => request.status === 'open' && task.callIds.includes(request.assignment?.callId))) throw new Error('Task has an open request');
  // A delivered-but-unclaimed relay attributed to this task would inject its
  // content on a later turn, after archival. Refuse until it is consumed.
  const pending = context.state.pendingMessages ?? [];
  if (pending.some(messageId => (context.state.messages?.[messageId] ?? []).includes(task.id))) throw new Error('Task has queued Coordinator messages; wait for them to run, then archive');
}
async function stableSurface(ctx, root) {
  const surface = await ctx.sessionQuery.readSurface(root.id);
  if (!Array.isArray(surface.events) || (root.agent.session.seq !== undefined && surface.capturedThroughSeq + 1 !== root.agent.session.seq)) throw new Error('Coordinator context changed; preview again');
  return surface.events;
}
const SUMMARY_TITLE = 200;
const SUMMARY_TEXT = 2000;
const summaryText = node => (node?.data?.message?.content ?? node?.data?.content ?? [])
  .filter(block => block?.type === 'text').map(block => block.text).join('\n').trim();
const clip = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
/**
 * Durable, deterministic task summary captured before the Coordinator context is
 * removed. It is the only broad-recall surface Clerk may search; raw session text
 * stays behind exact receipts. No model call and no session scan happen here.
 */
export function buildTaskSummary(root, task, plan, nodes, now = Date.now()) {
  const owned = new Set(plan?.seqs ?? []);
  const events = (nodes ?? []).filter(node => owned.has(node.seq));
  const exact = new Set((root.context?.state?.turns ?? []).filter(turn => turn.taskIds.length === 1 && turn.taskIds[0] === task.id).flatMap(turn => turn.seqs));
  const firstUser = events.find(node => node.type === 'user/message' && (!root.context || exact.has(node.seq)) &&
    [undefined, 'user'].includes((node.data?.message ?? node.data)?.source?.kind));
  const calls = (root.record.moduleCalls ?? []).filter(call => (task.callIds ?? []).includes(call.id));
  const instances = (root.record.moduleInstances ?? []).filter(instance => (task.instanceIds ?? []).includes(instance.id));
  const objectives = calls.map(call => call.objective).filter(Boolean);
  const outputs = calls.map(call => call.result?.summary).filter(Boolean);
  return {
    title: task.summary?.title || clip(summaryText(firstUser), SUMMARY_TITLE) || clip(objectives[0], SUMMARY_TITLE) || task.id,
    objective: clip([task.summary?.latest, ...objectives].filter(Boolean).join(' | '), SUMMARY_TEXT),
    tags: [...new Set(instances.map(instance => instance.alias).filter(Boolean))],
    artifacts: [...(task.summary?.artifacts ?? [])],
    outputs: clip(outputs.join(' | ') || task.summary?.outputs, SUMMARY_TEXT),
    instanceAliases: instances.map(instance => instance.alias).filter(Boolean),
    moduleRefs: instances.map(instance => instance.moduleRef).filter(Boolean),
    callIds: [...(task.callIds ?? [])],
    instanceIds: [...(task.instanceIds ?? [])],
    control: clone(task.control ?? null),
    lifecycle: clone(task.lifecycle ?? []),
    archivedAt: now,
    provenance: 'archive-time',
  };
}
function pendingOutputs(root, task) {
  const ids = new Set(task.callIds);
  return root.record.moduleCalls.filter(call => ids.has(call.id) && call.ownerId === root.id &&
    call.status === 'succeeded' && call.acceptance === 'pending')
    .map(call => ({ callId: call.id, resultHash: sha256(call.result ?? null) }))
    .sort((a, b) => a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0);
}
function stale() {
  throw Object.assign(new Error('Archive preview is stale; preview again'), { status: 409 });
}
function snapshot(root, task, nodes) {
  const plan = root.context.plan(root.agent.session, task.id, nodes);
  const outputs = pendingOutputs(root, task);
  const fingerprint = sha256({ surface: plan.fingerprint, outputs });
  return { plan, outputs, fingerprint };
}
export async function taskArchivePreview(runtime, rootId, taskId) {
  const root = runtime.root(rootId); assertIdle(root);
  const task = root.context.task(taskId); blockers(root, root.context, task);
  if (task.state === 'archived') throw new Error('Task is already archived');
  const nodes = await stableSurface(runtime.ctx, root);
  const { plan, outputs, fingerprint } = snapshot(root, task, nodes);
  // Context removal is staged for the next open Coordinator step. A preview
  // never writes to the session, and a later request commits the replacement
  // inside a real turn/step (developer/message is not a turn-independent event).
  return { taskId, fingerprint, pendingOutputs: outputs, removedCount: plan.seqs.length,
    recovering: false, alreadyArchived: false,
    removes: 'All attributed Coordinator task context, including user request, clarifications, results and final replies. A structured summary stays in the task record for Clerk recall; the Coordinator context keeps none of it.', historyPreserved: true };
}

// Publish acceptance and the completed receipt together. The session surface is
// left untouched until the next Coordinator request opens a real step.
async function commitArchive(runtime, root, task, intent, calls) {
  const state = root.context.state;
  const prior = state.archiveOperations ?? [];
  const before = calls.map(call => ({ ...call }));
  const beforeTask = { state: task.state, archivedAt: task.archivedAt, summary: task.summary, contextClearedAt: task.contextClearedAt };
  const receipt = { taskId: task.id, phase: 'committed', fingerprint: intent.fingerprint,
    acceptOutputs: intent.acceptOutputs, startedAt: intent.startedAt, completedAt: Date.now() };
  try {
    for (const call of calls) root.registry.accept(call.id, root.id, 'accept', '任务确认时接受输出');
    task.summary = intent.summary;
    task.state = 'archived'; task.archivedAt = receipt.completedAt;
    delete task.contextClearedAt;
    state.archiveOperations = [...prior.filter(op => op.taskId !== task.id), receipt];
    // Cold packs and their hot references commit together with the receipt.
    await runtime.save(root, { cool: true });
  } catch (error) {
    state.archiveOperations = prior;
    Object.assign(task, beforeTask);
    if (beforeTask.archivedAt === undefined) delete task.archivedAt;
    if (beforeTask.summary === undefined) delete task.summary;
    if (beforeTask.contextClearedAt === undefined) delete task.contextClearedAt;
    calls.forEach((call, i) => {
      delete call.acceptanceReason; delete call.acceptedAt;
      Object.assign(call, before[i]);
    });
    throw error;
  }
}
async function runArchive(runtime, rootId, { taskId, expectedHash, acceptOutputs = false }, actor) {
  const root = runtime.root(rootId);
  if (actor !== root.agent || runtime.ctx.agents.get(rootId) !== actor) throw new Error('Exact human-owned live Coordinator required');
  assertIdle(root);
  if (typeof actor.runMaintenance !== 'function') throw new Error('Host maintenance lock unavailable');
  // Claim maintenance synchronously; queued future input cannot race this plan.
  return actor.runMaintenance(async signal => runtime.serial(rootId, async () => {
    signal?.throwIfAborted?.();
    const task = root.context.task(taskId);
    if (task.state === 'archived') {
      const receipt = root.context.state.archiveOperations?.find(op => op.taskId === taskId && op.phase === 'committed');
      if (!receipt || receipt.fingerprint !== expectedHash || receipt.acceptOutputs !== acceptOutputs) stale();
      return { taskId, archived: true, ...(acceptOutputs ? { acceptedCallIds: [] } : {}), removed: 0 };
    }
    blockers(root, root.context, task);
    const nodes = await stableSurface(runtime.ctx, root);
    signal?.throwIfAborted?.();
    const view = snapshot(root, task, nodes);
    if (view.fingerprint !== expectedHash) stale();
    const acceptedCallIds = acceptOutputs ? view.outputs.map(output => output.callId) : [];
    if (acceptedCallIds.length && (typeof root.registry?.accept !== 'function' || typeof root.registry.callRecord !== 'function')) throw new Error('Native module registry is unavailable');
    const calls = acceptedCallIds.map(id => root.registry.callRecord(id, root.id));
    const summary = buildTaskSummary(root, task, view.plan, nodes);
    const intent = { taskId, startedAt: Date.now(), fingerprint: view.fingerprint, acceptOutputs, summary };
    if (sha256(pendingOutputs(root, task)) !== sha256(view.outputs)) stale();
    await commitArchive(runtime, root, task, intent, calls);
    const result = { taskId, archived: true, removed: view.plan.seqs.length };
    // A team that only served this task is retired once no active task refers
    // to it. The normal dispose path keeps the audit and disposes role sessions.
    const retirement = typeof runtime.retireCompletedTaskGroups === 'function'
      ? await runtime.retireCompletedTaskGroups(root) : { retired: [] };
    if (retirement.retired?.length) await runtime.save(root);
    return { ...clone(result), ...(retirement.retired?.length ? { retiredInstances: clone(retirement.retired) } : {}),
      ...(acceptOutputs ? { acceptedCallIds: clone(acceptedCallIds) } : {}) };
  }));
}
export async function archiveTask(runtime, rootId, { taskId, expectedHash }, actor) {
  return runArchive(runtime, rootId, { taskId, expectedHash, acceptOutputs: false }, actor);
}
/** One server-side idempotent human confirmation: accept pending outputs, then archive. */
export async function confirmTask(runtime, rootId, { taskId, expectedHash } = {}, actor) {
  if (typeof taskId !== 'string' || !taskId.trim()) throw new TypeError('taskId required');
  if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) throw new TypeError('Exact task preview fingerprint required');
  return runArchive(runtime, rootId, { taskId, expectedHash, acceptOutputs: true }, actor);
}

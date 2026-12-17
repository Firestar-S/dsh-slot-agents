import { randomUUID } from 'node:crypto';
import { clone, sha256 } from '../store/canonical.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';

function assertIdle(root) {
  if (root.agent.status !== 'idle') { const error = new Error('Wait for Coordinator to become idle before archiving'); error.status = 409; throw error; }
}
function blockers(root, context, task) {
  const calls = root.record.moduleCalls.filter(call => task.callIds.includes(call.id));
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
  const firstUser = events.find(node => node.type === 'user/message');
  const calls = (root.record.moduleCalls ?? []).filter(call => (task.callIds ?? []).includes(call.id));
  const instances = (root.record.moduleInstances ?? []).filter(instance => (task.instanceIds ?? []).includes(instance.id));
  const objectives = calls.map(call => call.objective).filter(Boolean);
  const outputs = calls.map(call => call.result?.summary).filter(Boolean);
  return {
    title: clip(summaryText(firstUser), SUMMARY_TITLE) || clip(objectives[0], SUMMARY_TITLE) || task.id,
    objective: clip(objectives.join(' | '), SUMMARY_TEXT),
    tags: [...new Set(instances.map(instance => instance.alias).filter(Boolean))],
    outputs: clip(outputs.join(' | '), SUMMARY_TEXT),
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
  const pending = root.context.state.archiveOperations?.find(op => op.taskId === task.id && op.phase === 'prepared');
  // Keep the original token across our own partial surface writes only. A new
  // output or changed context requires a fresh, explicit human confirmation.
  const resume = pending && sha256(pending.outputs) === sha256(outputs) && root.context.matchesArchive(pending, plan, nodes);
  const fingerprint = resume ? pending.fingerprint : sha256({ surface: plan.fingerprint, outputs });
  return { plan, outputs, pending, resume, fingerprint };
}
export async function taskArchivePreview(runtime, rootId, taskId) {
  const root = runtime.root(rootId); assertIdle(root);
  const task = root.context.task(taskId); blockers(root, root.context, task);
  if (task.state === 'archived') throw new Error('Task is already archived');
  const nodes = await stableSurface(runtime.ctx, root);
  const { plan, outputs, pending, resume, fingerprint } = snapshot(root, task, nodes);
  return { taskId, fingerprint, pendingOutputs: outputs, removedCount: (resume ? pending.plan : plan).seqs.length,
    recovering: Boolean(pending), alreadyArchived: false,
    removes: 'All attributed Coordinator task context, including user request, clarifications, results and final replies. A structured summary stays in the task record for Clerk recall; the Coordinator context keeps none of it.', historyPreserved: true };
}

async function prepareArchive(runtime, root, task, view, nodes, acceptOutputs) {
  const { plan, outputs, pending, resume, fingerprint } = view;
  if (resume) {
    if (pending.acceptOutputs !== acceptOutputs) stale();
    return pending;
  }
  const summary = buildTaskSummary(root, task, plan, nodes);
  if (pending) summary.title = pending.summary.title;
  const intent = { taskId: task.id, phase: 'prepared', startedAt: Date.now(), fingerprint, acceptOutputs,
    outputs, plan: clone(plan), messageIds: plan.runs.map(() => randomUUID()), summary };
  const state = root.context.state;
  const prior = state.archiveOperations ?? [];
  state.archiveOperations = [...prior.filter(op => op !== pending), intent];
  try { await runtime.save(root); }
  catch (error) { state.archiveOperations = prior; throw error; }
  return intent;
}

// Flush has succeeded. Publish acceptance and completed receipt together; if
// saving fails leave the intent retryable, not an in-memory archived shortcut.
async function commitArchive(runtime, root, task, intent, calls) {
  const operations = root.context.state.archiveOperations;
  const index = operations.indexOf(intent);
  const before = calls.map(call => ({ ...call }));
  const receipt = { taskId: task.id, phase: 'committed', fingerprint: intent.fingerprint,
    acceptOutputs: intent.acceptOutputs, startedAt: intent.startedAt, completedAt: Date.now() };
  try {
    for (const call of calls) root.registry.accept(call.id, root.id, 'accept', '任务确认时接受输出');
    task.summary = intent.summary;
    task.state = 'archived'; task.archivedAt = receipt.completedAt;
    operations[index] = receipt;
    // Cold packs and their hot references commit together with the receipt.
    await runtime.save(root, { cool: true });
  } catch (error) {
    operations[index] = intent;
    task.state = 'active'; delete task.archivedAt; delete task.summary;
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
    const sessions = runtime.ctx.get?.('sessions');
    if (typeof sessions?.flush !== 'function') throw new Error('Session flush is unavailable; refusing to claim persisted context archival');
    const acceptedCallIds = acceptOutputs ? view.outputs.map(output => output.callId) : [];
    if (acceptedCallIds.length && (typeof root.registry?.accept !== 'function' || typeof root.registry.callRecord !== 'function')) throw new Error('Native module registry is unavailable');
    const calls = acceptedCallIds.map(id => root.registry.callRecord(id, root.id));
    const intent = await prepareArchive(runtime, root, task, view, nodes, acceptOutputs);
    signal?.throwIfAborted?.();
    if (root.context.plan(actor.session, taskId, nodes).fingerprint !== view.plan.fingerprint ||
        sha256(pendingOutputs(root, task)) !== sha256(intent.outputs)) stale();
    root.context.replaceRuns(actor.session, intent.plan, intent.messageIds, nodes);
    await sessions.flush(actor.session);
    if (sha256(pendingOutputs(root, task)) !== sha256(intent.outputs)) stale();
    await commitArchive(runtime, root, task, intent, calls);
    const result = { taskId, archived: true, removed: intent.plan.seqs.length };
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

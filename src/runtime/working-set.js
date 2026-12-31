import { randomUUID } from 'node:crypto';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { groupTopics, recallTasks, formatRecall } from './topic-memory.js';
import { deliveryView } from './delivery-view.js';

const HOUR = 3600000;
const text = message => (message?.content ?? []).filter(block => block?.type === 'text' && typeof block.text === 'string')
  .map(block => block.text).join(' ').replace(/\s+/gu, ' ').trim();
const clip = (value, n) => value.slice(0, n).replace(/[\uD800-\uDBFF]$/, '');
const field = (values, n = 800) => clip([...new Set(values.filter(Boolean))].join(' | '), n);
const replacement = turn => String(turn.id).startsWith('replacement-');
const relevant = task => !task.provisional && task.summary;

// Once per legacy turn, then only at the end of new turns. Keep no transcript
// copies: the exact log supplies short extracts for the derived search card.
async function indexTurns(root) {
  const { turns, tasks } = root.context.state;
  const byId = new Map(tasks.map(task => [task.id, task]));
  const session = root.agent.session, events = new Map();
  const unindexed = new Set(turns.filter(turn => turn.ended && !turn.indexed && !replacement(turn)));
  const seqs = [...unindexed].flatMap(turn => turn.seqs ?? []);
  if (seqs.length) {
    if (session?.readEvents) {
      // Read only previously unindexed ranges. Gaps can contain arbitrarily
      // large tool payloads; never rescan the whole session for a new turn.
      const needed = new Set(seqs);
      const ordered = [...needed].sort((a, b) => a - b);
      for (let i = 0; i < ordered.length;) {
        const start = ordered[i++];
        while (i < ordered.length && ordered[i] < start + 512) i++;
        for (const event of await session.readEvents(start, ordered[i - 1] + 1)) {
          if (needed.has(event.seq) && ['user/message', 'assistant/message'].includes(event.type)) events.set(event.seq, event);
        }
      }
    } else {
      for (const event of root.context.events?.() ?? []) events.set(event.seq, event);
    }
  }
  let ordinal = 0, dirty = false;
  const latest = new Map(), open = new Set(), updates = new Map();
  for (const turn of turns) {
    if (replacement(turn)) continue;
    if (!turn.ended) { for (const id of turn.taskIds) open.add(id); continue; }
    if (!turn.indexed && !unindexed.has(turn)) { for (const id of turn.taskIds) open.add(id); continue; }
    if (!turn.indexed) {
      const task = turn.taskIds.length === 1 && byId.get(turn.taskIds[0]);
      for (const seq of turn.seqs ?? []) {
        const event = events.get(seq);
        if (!event || event.surfaceOp?.op === 'replace') continue;
        const message = event.data?.message ?? event.data;
        const human = event.type === 'user/message' && message?.source?.kind === 'user';
        if (human) turn.human = true;
        if (!task || task.state !== 'active' || (!human && event.type !== 'assistant/message')) continue;
        const value = text(message);
        if (!value) continue;
        const delta = updates.get(task.id) ?? {};
        if (human) { delta.first ??= clip(value, 160); delta.latest = clip(value, 240); }
        else if (!event.data.interrupted && !message.content.some(block => block.type === 'tool-call')) delta.answer = clip(value, 360);
        updates.set(task.id, delta);
      }
      turn.indexed = true; dirty = true;
    }
    if (turn.human) ordinal++;
    for (const id of turn.taskIds) latest.set(id, { ordinal, at: turn.endedAt, outcome: turn.outcome });
  }
  return { latest, open, updates, ordinal, dirty };
}

// Build reverse holds once per pass, including child work and pending relays.
function holds(root) {
  const { record, context: { state } } = root;
  const calls = new Map(record.moduleCalls.map(call => [call.id, call]));
  const held = new Set(state.pending), blocked = new Set(), instances = new Set(), attention = new Set();
  const hold = (id, urgent) => {
    for (let call = calls.get(id); call; call = calls.get(call.parentCallId)) {
      if (urgent ? attention.has(call.id) : blocked.has(call.id)) break;
      blocked.add(call.id); if (urgent) attention.add(call.id);
    }
  };
  for (const id of state.pendingMessages ?? []) for (const owner of state.messages[id] ?? []) held.add(owner);
  for (const msg of [...(root.agent.inbox?.nextTurn ?? []), ...(root.agent.inbox?.nextStep ?? [])]) {
    for (const owner of state.messages[msg.id] ?? []) held.add(owner);
  }
  for (const call of calls.values()) {
    if (!CALL_TERMINAL.has(call.status) || call.status === 'indeterminate' || (call.parentCallId && call.acceptance === 'pending'))
      hold(call.id, ['paused', 'indeterminate'].includes(call.status));
  }
  for (const item of record.notifications ?? []) if (item.state === 'pending') hold(item.callId, Boolean(item.lastError));
  for (const item of record.deliveries ?? []) if (DELIVERY_PENDING.has(item.state)) {
    for (const id of [item.callId, item.assignment?.callId, item.assignment?.targetCallId]) hold(id, item.state === 'unconfirmed');
    for (const id of [item.assignment?.instanceId, item.assignment?.targetInstanceId]) if (id) instances.add(id);
  }
  const resolved = new Set((record.requests ?? []).filter(item => item.status === 'resolved').map(item => item.escalatedFrom));
  for (const request of record.requests ?? []) if (request.status === 'open' || request.status === 'escalated' && !resolved.has(request.id)) {
    hold(request.assignment?.callId, true); hold(request.ownerCallId, true);
  }
  for (const query of record.queries ?? []) if (!['completed', 'failed'].includes(query.status)) {
    for (const id of query.taskIds ?? []) held.add(id);
    hold(query.callId, false);
  }
  return { held, blocked, instances, calls, attention };
}

function summarize(task, calls, instances, delta) {
  const old = task.summary ?? {};
  const title = old.title || delta?.first || clip(calls[0]?.objective ?? '', 160);
  const latest = delta?.latest ?? old.latest ?? '';
  const answer = delta?.answer ?? old.answer ?? '';
  const aliases = instances.map(item => item.alias).filter(Boolean);
  const results = calls.slice().reverse().map(deliveryView);
  const outputs = results.flatMap(view => [view.summary, view.verificationGap]);
  const artifacts = [...new Set(results.flatMap(view => view.artifacts ?? []))].slice(0, 4);
  return { title, latest, answer,
    objective: field([latest !== title && latest, ...calls.slice().reverse().map(call => call.objective)]),
    outputs: field([...outputs, answer]), artifacts, tags: [...new Set(aliases)], instanceAliases: aliases,
    callIds: [...task.callIds], instanceIds: instances.map(item => item.id), provenance: 'working-set' };
}

export function regroup(tasks) {
  const topics = groupTopics(tasks.filter(relevant));
  for (const task of tasks) task.topicId = topics.get(task.id) ?? task.id;
}

/** A reversible context residency decision. Never changes ownership, execution,
 * approval, or acceptance. In particular, cold tasks remain human-confirmable. */
export async function refreshWorkingSet(root, { now = Date.now(), pressure = false } = {}) {
  const { tasks } = root.context.state;
  if (!tasks.length) return false;
  const index = await indexTurns(root), locks = holds(root);
  const instances = new Map(root.record.moduleInstances.map(item => [item.id, item]));
  let changed = index.dirty, regroupNeeded = false;
  for (const task of tasks) {
    if (!task.topicId) regroupNeeded = true;
    if (task.state === 'archived' || task.provisional) continue;
    const turn = index.latest.get(task.id), delta = index.updates.get(task.id);
    const calls = task.callIds.map(id => locks.calls.get(id)).filter(Boolean);
    const groups = [...new Set([...task.instanceIds, ...calls.map(call => call.instanceId)])].map(id => instances.get(id)).filter(Boolean);
    const attention = Boolean(task.control?.pausedAt || (turn?.outcome && turn.outcome !== 'completed') ||
      calls.length !== task.callIds.length || calls.some(call => locks.attention.has(call.id) || ['failed', 'indeterminate'].includes(call.status) || call.acceptance === 'rejected') ||
      groups.some(item => item.status === 'failed'));
    const finished = Boolean(turn && !index.open.has(task.id) && !locks.held.has(task.id) && !task.callIds.some(id => locks.blocked.has(id)) &&
      !task.instanceIds.some(id => locks.instances.has(id)) && !groups.some(item => item.status === 'creating' || item.pendingCall));
    const lastActivityAt = calls.reduce((at, call) => Math.max(at, call.finishedAt ?? 0), turn?.at ?? task.createdAt ?? now);
    const age = now - lastActivityAt, distance = index.ordinal - (turn?.ordinal ?? index.ordinal);
    const memory = !finished || attention || task.pinned ? 'hot'
      : task.memory === 'cold' || age >= 24 * HOUR || distance >= 10 || (pressure && distance >= 3) ? 'cold'
      : distance >= 3 || age >= HOUR ? 'warm' : 'hot';
    if (delta || !task.summary || task.finished !== finished || task.summary.callIds?.length !== calls.length || task.lastActivityAt !== lastActivityAt) {
      task.summary = summarize(task, calls, groups, delta);
      regroupNeeded = true;
    }
    if (task.memory !== memory || task.finished !== finished || task.attention !== attention || task.lastActivityAt !== lastActivityAt) {
      Object.assign(task, { memory, finished, attention, lastActivityAt }); changed = true;
    }
  }
  if (regroupNeeded) regroup(tasks);
  return changed || regroupNeeded;
}

/** Only a genuine human input can retrieve data. The Host commits the extra
 * snapshot with the step, so retries and replay never need a second inference. */
export function withRecall(root, decision) {
  if (decision?.kind !== 'enter' || !root.record.enabled || root.record.paused || root.record.userPaused) return decision;
  const users = decision.messages.filter(msg => msg.source?.kind === 'user');
  if (users.length !== 1 || decision.messages.some(msg => msg.source?.kind === 'slot-agents-recall' || msg.source?.kind === 'agent-message')) return decision;
  const tasks = root.context.state.tasks.filter(relevant);
  const context = formatRecall(recallTasks(tasks, clip(text(users[0]), 2000)));
  if (!context) return decision;
  const snapshot = { id: `recall-${randomUUID()}`, role: 'user', source: { kind: 'slot-agents-recall', form: 'snapshot' }, content: [{ type: 'text', text: context }] };
  return { ...decision, messages: [snapshot, ...decision.messages] };
}

export async function setTaskPreference(runtime, rootId, { taskId, topicId, pinned } = {}, actor) {
  return runtime.serial(rootId, async () => {
    const root = runtime.root(rootId);
    if (!actor || root.agent !== actor || runtime.ctx.agents.get(root.id) !== actor) throw new Error('Exact human-owned live Coordinator required');
    const task = root.context.task(taskId), tasks = root.context.state.tasks;
    if (task.state !== 'active' || task.provisional) throw new Error('请选择已派发的非归档任务');
    if ((topicId === undefined) === (pinned === undefined) || (pinned !== undefined && typeof pinned !== 'boolean')) throw new Error('Invalid task preference');
    const before = tasks.map(item => ({ item, topicOverride: item.topicOverride, topicId: item.topicId }));
    const oldPin = task.pinned, oldMemory = task.memory;
    try {
      if (topicId !== undefined) {
        const target = root.context.task(topicId);
        if (!relevant(target) || !relevant(task)) throw new Error('话题尚未生成');
        // Keep other members in place when moving the original representative.
        const source = tasks.filter(t => t !== task && t.topicId === task.topicId);
        const dest = topicId === task.id ? [] : tasks.filter(t => t !== task && t.topicId === target.topicId);
        for (const item of source) item.topicOverride = source[0].id;
        for (const item of [...dest, task]) item.topicOverride = dest[0]?.id ?? task.id;
        regroup(tasks);
      } else {
        task.pinned = pinned;
        if (pinned) task.memory = 'hot';
      }
      await runtime.save(root);
      return { taskId, topicId: task.topicId ?? taskId, pinned: Boolean(task.pinned) };
    } catch (error) {
      const restore = (item, key, value) => { if (value === undefined) delete item[key]; else item[key] = value; };
      for (const row of before) for (const key of ['topicOverride', 'topicId']) restore(row.item, key, row[key]);
      restore(task, 'pinned', oldPin); restore(task, 'memory', oldMemory); throw error;
    }
  });
}

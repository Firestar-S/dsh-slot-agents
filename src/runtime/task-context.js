import { randomUUID } from 'node:crypto';
import { clone, sha256 } from '../store/canonical.js';

const MESSAGE_TYPES = new Set(['user/message', 'assistant/message', 'tool/result', 'developer/message']);
const SOURCE = 'slot-agents-task-context';
const ROUTING_GLOBAL = new Set(['runtime-context', 'user-approval', 'model-selection', 'time-context']);
const unique = values => [...new Set(values)];
const sourceOf = event => event.data?.message?.source ?? event.data?.source;
const messageOf = event => event.data?.message ?? event.data;

/** User-task membership (task-record routing/audit), not the signed ledger task.
 * A user task owns call/instance links; completion/archival is HUMAN owned. */
export class TaskContext {
  constructor(record, { now = Date.now, events = () => [] } = {}) {
    this.record = record; this.now = now; this.events = events;
    this.state = record.taskContext ??= { version: 1, tasks: [], turns: [], messages: {}, pending: [] };
    if (this.state.version !== 1) throw new Error('Unsupported task context index');
    // A provisional task whose turn already ended was answered directly (a
    // read-only inspect_call answer or ordinary prose) and never dispatched a
    // module/service. It is no longer a fresh turn: let the human confirm it and
    // stop it from blocking unrelated group retirement. Repair on load as well as
    // at future turn ends so existing records recover without manual edits.
    const ended = new Set(this.state.turns.filter(turn => turn.ended).flatMap(turn => turn.taskIds ?? []));
    for (const task of this.state.tasks) {
      if (task.state === 'active' && task.provisional === true && !(task.callIds?.length) && !(task.instanceIds?.length) && ended.has(task.id)) {
        task.provisional = false; task.dispatched = true; task.settled = true;
      }
    }
  }
  task(id) { const task = this.state.tasks.find(task => task.id === id); if (!task) throw new Error('Unknown user task'); return task; }
  // Archive ownership covers the whole turn. Dispatch has exactly one focus
  // when the Coordinator selected a target; never rewrite earlier owners.
  current() {
    const turn = this.state.turns.at(-1);
    return turn?.taskIds.includes(turn.focus) ? [turn.focus] : turn?.taskIds ?? [];
  }
  cards(state) {
    return this.state.tasks.filter(task => task.state === state).map(task => ({
      id: task.id, createdAt: task.createdAt, callIds: [...(task.callIds ?? [])], instanceIds: [...(task.instanceIds ?? [])],
      paused: Boolean(task.control?.pausedAt), cancelled: Boolean(task.control?.cancelledAt),
      memory: state === 'archived' ? 'archived' : task.memory ?? 'hot', pinned: Boolean(task.pinned),
      topicId: task.topicId ?? task.id, lastActivityAt: task.lastActivityAt ?? task.archivedAt ?? task.createdAt,
      title: task.summary?.title ?? '', attention: Boolean(task.attention), finished: state === 'archived' || Boolean(task.finished),
    }));
  }
  active() { return this.cards('active'); }
  history() { return this.cards('archived'); }
  wake(task) {
    task.memory = 'hot'; task.finished = false;
    delete task.coldClearedAt;
  }
  select(id) {
    const task = this.task(id);
    if (task.state !== 'active') throw new Error('Archived tasks are recalled through Clerk, not silently reactivated');
    if (task.control?.cancelledAt) throw new Error('Cancelled tasks cannot be continued; start a new task instead');
    const turn = this.state.turns.at(-1);
    if (!turn || turn.ended) throw new Error('Select task within the current user turn');
    const currentIds = unique(turn.taskIds);
    const provisional = currentIds.map(key => this.task(key)).filter(item => item.provisional);
    if (provisional.length > 1) throw new Error('Multiple new requests in this turn; clarify task ownership before dispatch');
    const previous = provisional[0];
    if (previous?.id === id) throw new Error('Select an existing task, not the provisional request');
    if (turn.dispatched && !currentIds.includes(id)) throw new Error('Select every target before dispatching this turn');
    if (!previous && currentIds.length && !currentIds.includes(id) && !turn.focus) {
      throw new Error('Cannot rebind an already routed turn; select the existing task before dispatching');
    }
    if (previous && (previous.dispatched || previous.callIds.length || previous.instanceIds.length || previous.queries?.length)) {
      throw new Error('Select the existing task before dispatching this turn');
    }
    // This turn continues an existing task and nothing was dispatched yet: the
    // provisional request card must not survive as a second live task, or its
    // original text would leak past the archival of the real task.
    const replace = value => value === previous?.id ? id : value;
    if (previous) {
      this.state.tasks = this.state.tasks.filter(item => item.id !== previous.id);
      for (const prior of this.state.turns) prior.taskIds = unique(prior.taskIds.map(replace));
      this.state.pending = this.state.pending.map(replace);
      for (const [messageId, ids] of Object.entries(this.state.messages)) this.state.messages[messageId] = unique(ids.map(replace));
    }
    turn.taskIds = unique([...turn.taskIds.map(replace), id]);
    // Recovered data may still prefer ordering; every record keeps the task id.
    turn.focus = id;
    this.wake(task);
    return { taskId: id, rebinding: previous?.id ?? null, currentTurn: turn.id };
  }
  markDispatch() {
    const turn = this.state.turns.at(-1);
    if (turn && !turn.ended) turn.dispatched = true;
  }
  dispatched(taskIds = this.current()) {
    this.markDispatch();
    for (const id of taskIds) { const task = this.task(id); task.dispatched = true; task.provisional = false; }
  }
  // A reused instance isn't proof of continuation. Only an explicit continuation
  // on a verified Coordinator-owned instance may resolve a provisional request.
  continueInstance(instanceId) {
    const turn = this.state.turns.at(-1);
    if (!turn || turn.ended) throw new Error('Continuation needs an open turn');
    const owners = this.continuationOwners(instanceId);
    const named = owners.filter(id => turn.taskIds.includes(id));
    const fresh = turn.taskIds.length === 1 && this.task(turn.taskIds[0]).provisional;
    const target = named.includes(turn.focus) ? turn.focus : named.length === 1 ? named[0]
      : fresh && owners.length === 1 ? owners[0] : null;
    if (!target) throw new Error('Ambiguous or conflicting continuation; list_active_tasks then select_task before dispatch');
    this.select(target);
  }
  // Reuse can link a later task to a call but not to the instance's creation.
  // Such a task also makes implicit ownership ambiguous.
  continuationOwners(instanceId) {
    const calls = new Set((this.record.moduleCalls ?? []).filter(call => call.instanceId === instanceId).map(call => call.id));
    return this.state.tasks.filter(task => task.state === 'active' &&
      (task.instanceIds.includes(instanceId) || task.callIds.some(id => calls.has(id)))).map(task => task.id);
  }
  // Use the Host as the source of truth. Never persist prompt text in routing
  // cards, trust relays as user input, or leak mixed-turn text across archives.
  feedbackForCall(callId) {
    const owners = this.forCall(callId);
    if (owners.length !== 1) return [];
    const [taskId] = owners, task = this.task(taskId);
    if (task.state !== 'active' || task.control?.cancelledAt) return [];
    let events;
    try { events = this.events(); } catch { return []; }
    if (!Array.isArray(events)) return [];
    const owned = new Set(this.state.turns.filter(turn => turn.taskIds.length === 1 && turn.taskIds[0] === taskId).flatMap(turn => turn.seqs));
    const feedback = [];
    for (let i = events.length - 1; i >= 0 && feedback.length < 3; i--) {
      const event = events[i];
      if (event.type !== 'user/message' || !owned.has(event.seq) || sourceOf(event)?.kind !== 'user' || event.surfaceOp?.op === 'replace') continue;
      const message = messageOf(event);
      if (message.role !== 'user' || typeof message.id !== 'string' || !message.id || !Array.isArray(message.content)) continue;
      const text = message.content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n').trim();
      if (!text) continue;
      const excerpt = Array.from(text.slice(0, 720)).slice(0, 360).join('');
      feedback.unshift({ messageId: message.id, taskId, excerpt, truncated: excerpt.length < text.length });
    }
    return feedback;
  }
  link(kind, id, taskIds = this.current()) {
    this.stageLinks([[kind, id, taskIds]])();
  }
  /** Resolve every link before touching live ownership. Publish synchronously. */
  stageLinks(links) {
    const changes = new Map();
    for (const [kind, id, taskIds] of links) for (const taskId of taskIds) {
      const task = this.task(taskId);
      if (task.state !== 'active') continue;
      const field = kind === 'call' ? 'callIds' : 'instanceIds';
      if (!changes.has(task)) changes.set(task, { provisional: false });
      const change = changes.get(task);
      change[field] = unique([...(change[field] ?? task[field]), id]);
    }
    return () => {
      for (const [task, change] of changes) { Object.assign(task, change); this.wake(task); }
    };
  }
  forCall(callId) { return this.state.tasks.filter(task => task.callIds.includes(callId)).map(task => task.id); }
  forInstance(instanceId) { return this.state.tasks.filter(task => task.instanceIds.includes(instanceId)).map(task => task.id); }
  message(id, taskIds) { if (id) this.state.messages[id] = unique(taskIds); }
  /** A tool result that lists routing cards is shared by every listed task. */
  indexMessage(id, taskIds) { if (id) this.state.messages[id] = unique([...(this.state.messages[id] ?? []), ...taskIds]); }
  observe(event) {
    if (!Number.isSafeInteger(event?.seq) || sourceOf(event)?.kind === SOURCE) return;
    if (event.type === 'turn/start') {
      this.state.turns.push({ id: event.data.turn, taskIds: this.state.pending.splice(0), seqs: (this.state.pendingSeqs ?? []).splice(0), ended: false });
      this.state.pendingMessages?.splice(0);
    }
  // A plugin initialized inside a running turn saw the Host's user/message but
  // not its preceding turn/start. Bootstrap a current record for this observed
  // turn; the task/message association below fills its ownership.
  else if (event.type === 'user/message' && !this.state.turns.some(turn => !turn.ended)) this.state.turns.push({ id: 0, taskIds: [], seqs: [], ended: false });
    const turn = this.state.turns.at(-1);
    if (event.type === 'user/message') {
      const message = messageOf(event), source = sourceOf(event);
      let ids = (this.state.messages[message?.id] ?? []).filter(id => this.state.tasks.some(task => task.id === id && task.state === 'active'));
      if (source?.kind === 'user') {
        if (turn && !turn.ended) turn.human = true;
        // The routing index stores an id and lifecycle state, never the user's business
        // text: copying the request here would survive archival on the model surface.
        const task = { id: `task-group-${randomUUID()}`, state: 'active', provisional: true, createdAt: event.time ?? this.now(), callIds: [], instanceIds: [] };
        this.state.tasks.push(task); ids = [task.id];
        // Aliases are reusable, and a mention is not a continuation request.
        if (turn && !turn.ended) delete turn.focus;
      }
      if (ids.length) {
        for (const id of ids) this.wake(this.task(id));
        if (turn && !turn.ended) turn.taskIds = unique([...turn.taskIds, ...ids]);
        else { this.state.pending = unique([...this.state.pending, ...ids]); this.state.pendingSeqs ??= []; this.state.pendingSeqs.push(event.seq); this.state.pendingMessages ??= []; if (message?.id) this.state.pendingMessages.push(message.id); }
      }
    }
    if (turn && !turn.ended && MESSAGE_TYPES.has(event.type) && !ROUTING_GLOBAL.has(sourceOf(event)?.kind)) turn.seqs.push(event.seq);
    if (event.type === 'turn/end' && turn) {
      // The turn is over: a provisional task with no dispatch was answered or
      // parked directly. It can be confirmed and must not block unrelated group
      // retirement. (A task that still has calls/instances is handled by them.)
      for (const taskId of turn.taskIds ?? []) {
        const task = this.task(taskId);
        if (task.state === 'active' && task.provisional === true && !(task.callIds?.length) && !(task.instanceIds?.length)) {
          task.provisional = false; task.dispatched = true; task.settled = true;
        }
      }
      turn.ended = true; turn.endedAt = event.time ?? this.now();
      if (event.data?.reason?.kind) turn.outcome = event.data.reason.kind;
    }
  }
  plan(session, taskId, nodes) {
    const task = this.task(taskId);
    if (task.state === 'archived') return { taskId, alreadyArchived: true, runs: [], seqs: [], fingerprint: sha256({ taskId, archived: true }) };
    if (!Array.isArray(nodes)) throw new Error('Stable sessionQuery surface is required');
    const affected = this.state.turns.filter(turn => turn.taskIds.includes(taskId));
    if (affected.some(turn => !turn.ended)) throw new Error('Wait for the task turn to finish');
    const owned = new Set(affected.flatMap(turn => turn.seqs));
    // Our own replacements either never ran (seqs stay owned) or cite the full
    // ancestry chain, so recovery follows citations transitively regardless of
    // how many mixed-turn archives preceded a crash.
    const original = new Set(owned);
    const recoverable = new Set(owned);
    for (let changed = true; changed;) {
      changed = false;
      for (const node of nodes) if (sourceOf(node)?.kind === SOURCE && node.sourceEventSeqs?.some(seq => recoverable.has(seq)) && !recoverable.has(node.seq)) { recoverable.add(node.seq); changed = true; }
    }
    // A foreign rewrite of owned context would break exact task attribution.
    // Refuse it instead of deleting another task or leaving a misleading summary.
    for (const node of nodes) if (node.surfaceOp?.op === 'replace' && sourceOf(node)?.kind !== SOURCE && node.type !== 'system/message' && node.sourceEventSeqs?.some(seq => recoverable.has(seq))) throw new Error('Task surface was externally compacted; exact context ownership needs rebuilding');
    const candidates = nodes.filter(node => recoverable.has(node.seq) && MESSAGE_TYPES.has(node.type));
    return this.planRuns(session, taskId, nodes, candidates, affected, original);
  }
  /** Plan removal of the remaining context of an archived task. The commit
   * happens inside the next open Host step, because developer/message is a
   * step event. Direct turn ownership, not replacement ancestry: replacement
   * cards created for other active tasks must stay on the surface until those
   * tasks are archived themselves. */
  planArchived(session, taskId, nodes) {
    const task = this.task(taskId);
    if (task.state !== 'archived') throw new Error('Only archived task context can be cleared');
    if (!Array.isArray(nodes)) throw new Error('Stable sessionQuery surface is required');
    const affected = this.state.turns.filter(turn => turn.taskIds.includes(taskId));
    if (affected.some(turn => !turn.ended)) throw new Error('Archived task still has an open turn');
    const owned = new Set(affected.flatMap(turn => turn.seqs));
    const candidates = nodes.filter(node => owned.has(node.seq) && MESSAGE_TYPES.has(node.type));
    return this.planRuns(session, taskId, nodes, candidates, affected, owned);
  }
  planCold(session, tasks, nodes) {
    const targets = new Set(tasks.map(task => task.id));
    const inactive = new Set(this.state.tasks.filter(task => task.state === 'archived' ||
      task.memory === 'cold' && task.coldClearedAt && !task.pinned && task.finished).map(task => task.id));
    const owned = new Set();
    for (const turn of this.state.turns) {
      if (!turn.ended || !turn.taskIds.some(id => targets.has(id)) || !turn.taskIds.every(id => targets.has(id) || inactive.has(id))) continue;
      for (const seq of turn.seqs) owned.add(seq);
    }
    // Only shadow original, directly indexed events. Never follow a foreign
    // compactor's provenance or erase a live sibling in a mixed turn.
    const candidates = nodes.filter(node => owned.has(node.seq) && MESSAGE_TYPES.has(node.type) &&
      (node.surfaceOp?.op !== 'replace' || sourceOf(node)?.kind === SOURCE));
    return this.planRuns(session, null, nodes, candidates, [], []);
  }
  planRuns(session, taskId, nodes, candidates, affected, provenance) {
    const selected = new Set(candidates.map(node => node.seq));
    const callIds = new Map(), resultIds = new Map();
    for (const node of nodes) {
      const message = messageOf(node);
      if (node.type === 'assistant/message') for (const block of message?.content ?? []) if (block.type === 'tool-call') callIds.set(block.id, node.seq);
      if (node.type === 'tool/result') resultIds.set(message?.toolCallId ?? message?.source?.callId, node.seq);
    }
    for (const [id, seq] of callIds) if (selected.has(seq) !== selected.has(resultIds.get(id))) throw new Error('Task context tool call/result closure is incomplete');
    for (const [id, seq] of resultIds) if (selected.has(seq) && !callIds.has(id)) throw new Error('Task context contains an orphan tool result');
    const runs = [];
    for (const [index, node] of nodes.entries()) {
      if (!selected.has(node.seq)) continue;
      const current = runs.at(-1);
      if (current && current.endIndex + 1 === index) { current.endIndex = index; current.seqs.push(node.seq); }
      else runs.push({ startIndex: index, endIndex: index, seqs: [node.seq] });
    }
    // DSH requires every shadowed node in sourceEventSeqs and allows citing
    // additional earlier events. Persist the complete provenance root set on
    // each run so a later crash or two-stage mixed archive can still recover.
    const roots = [...provenance].sort((a, b) => a - b);
    for (const run of runs) {
      // The Host validates the complete shadowed surface range, including
      // interleaved nodes that are not themselves task-owned.
      const shadowed = nodes.slice(run.startIndex, run.endIndex + 1).map(node => node.seq);
      run.sources = [...new Set([...run.seqs, ...roots, ...shadowed])].sort((a, b) => a - b);
    }
    const otherIds = unique(affected.flatMap(turn => turn.taskIds).filter(id => id !== taskId && this.task(id).state === 'active'));
    // Rebuild only OTHER active routing cards for mixed turns, never archived
    // task text, original user prompt, result, or an archived-task summary.
    const remaining = otherIds.map(id => { const item = this.task(id); return { taskId: id, callIds: item.callIds, instanceIds: item.instanceIds }; });
    const plan = { taskId, runs, seqs: candidates.map(node => node.seq), otherIds, remaining, generation: session.surface?.contentGeneration ?? session.seq ?? 0 };
    return { ...plan, fingerprint: sha256(plan) };
  }
  apply(session, plan, nodes, position) {
    const fresh = this.plan(session, plan.taskId, nodes);
    if (fresh.fingerprint !== plan.fingerprint) throw new Error('Task context changed; preview again');
    if (fresh.alreadyArchived) return { taskId: plan.taskId, archived: true, removed: 0 };
    this.replaceRuns(session, fresh, fresh.runs.map(() => randomUUID()), nodes, position);
    const task = this.task(plan.taskId); task.state = 'archived'; task.archivedAt = this.now();
    return { taskId: task.id, archived: true, removed: fresh.seqs.length };
  }
  // A retry may see originals, replacements, or a prefix of replacements. Never
  // shadow an unexpected intervening event, even if both endpoints still exist.
  matchesArchive(operation, fresh, nodes) {
    const { plan, messageIds } = operation;
    if (sha256(plan.remaining) !== sha256(fresh.remaining)) return false;
    const replacements = new Map(nodes.filter(node => sourceOf(node)?.kind === SOURCE).map(node => [messageOf(node).id, node.seq]));
    const expected = [];
    for (const [index, run] of plan.runs.entries()) {
      const seq = replacements.get(messageIds[index]);
      if (seq !== undefined) expected.push(seq);
      else {
        const start = nodes.findIndex(node => node.seq === run.seqs[0]);
        if (start < 0 || run.seqs.some((seq, i) => nodes[start + i]?.seq !== seq)) return false;
        expected.push(...run.seqs);
      }
    }
    return sha256(expected) === sha256(fresh.seqs);
  }
  // A saved message id identifies a replacement even if append succeeded but
  // the final metadata save failed. The caller must supply the open Host
  // turn/step: developer/message outside a step corrupts the persisted log.
  replaceRuns(session, plan, messageIds, nodes, position) {
    if (!Number.isSafeInteger(position?.turn) || position.turn < 1 ||
        !Number.isSafeInteger(position?.step) || position.step < 1) {
      throw new Error('An open Host turn and step are required to replace task context');
    }
    if (!Array.isArray(messageIds) || messageIds.length !== plan.runs.length) {
      throw new TypeError('replacement message ids must match the planned runs');
    }
    const existing = new Map(nodes.filter(node => sourceOf(node)?.kind === SOURCE).map(node => [messageOf(node).id, node]));
    for (const [index, run] of plan.runs.entries()) {
      const id = messageIds[index];
      if (typeof id !== 'string' || !id) throw new TypeError('replacement message id is required');
      const content = index === 0 && plan.remaining.length ? [{ type: 'text', text: `Active routing tasks:\n${JSON.stringify(plan.remaining)}` }] : [];
      const event = existing.get(id) ?? session.append('developer/message', {
        turn: position.turn, step: position.step,
        message: { id, role: 'developer', source: { kind: SOURCE }, content } },
      { surfaceOp: { op: 'replace', startSeq: run.seqs[0], endSeq: run.seqs.at(-1) }, sourceEventSeqs: run.sources });
      const turnId = `replacement-${event.seq}`;
      if (content.length && !this.state.turns.some(turn => turn.id === turnId)) {
        // Never put a synthetic closed turn after the currently open turn.
        const index = this.state.turns.findIndex(turn => !turn.ended);
        this.state.turns.splice(index < 0 ? this.state.turns.length : index, 0, { id: turnId, taskIds: plan.otherIds, seqs: [event.seq], ended: true });
      }
    }
  }
}

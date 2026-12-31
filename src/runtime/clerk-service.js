import { randomUUID } from 'node:crypto';
import { clone } from '../store/canonical.js';
import { ROLE } from '../core/roles.js';

const uid = prefix => `${prefix}-${randomUUID()}`;

// Resolve from the original call, not its public card. Never forward ledger
// definitions, signatures, results or dispatch details into the Clerk context.
function roundFor(ledger, call) {
  const ref = { callId: call.id, taskId: call.taskId ?? null };
  if (ref.taskId) {
    const archived = ledger?.getArchived?.(ref.taskId);
    if (archived) return { ...ref, status: archived.status ?? null, finalStatus: archived.finalStatus ?? null, boundAgentId: archived.boundAgentId ?? null };
    try {
      const hot = ledger?.getTask?.(ref.taskId);
      if (hot) return { ...ref, status: hot.status ?? null, boundAgentId: hot.boundAgentId ?? null };
    } catch (error) {
      // NativeLedger rejects missing hot tasks; older roots may lack both views.
      if (error.message !== 'Unknown task') throw error;
    }
  }
  return { ...ref, status: 'unavailable' };
}

/** Read-only Clerk query lifecycle. It never dispatches work or grants authority. */
export class ClerkService {
  constructor(runtime) { this.runtime = runtime; }

  queryFor(root, member) {
    const query = root.record.queries?.find(item => item.id === member.assignment?.queryId);
    if (member.role !== ROLE.Clerk || !query) throw new Error('No Clerk query assignment');
    return query;
  }

  async query(root, member, args) {
    const runtime = this.runtime;
    const query = { id: uid('query'), ownerId: runtime.owner(root, member), scope: args.scope ?? 'all', query: args.query, ids: args.ids ?? [], ...(args.from !== undefined ? { from: args.from } : {}), ...(args.to !== undefined ? { to: args.to } : {}),
      resume: clone(member.assignment), instanceId: member.instanceId, callId: member.assignment?.callId ?? null, witnessCallId: args.callId ?? null,
      taskIds: member.role === ROLE.Coordinator ? root.context?.current() ?? [] : root.context?.forCall(member.assignment?.callId) ?? [], receipts: [], sources: [] };
    root.context?.dispatched(query.taskIds);
    root.record.queries ??= []; root.record.queries.push(query);
    const clerkPosition = Object.entries(root.record.module.positions).find(([, spec]) => spec.role === ROLE.Clerk)?.[0];
    // Clerk is a read-only root service position; use explicit default if omitted.
    const clerk = await runtime.createRole(root, { role: ROLE.Clerk, ownerId: query.ownerId, instanceId: null, position: clerkPosition ?? '__clerk' });
    runtime.enqueue(root, clerk, { purpose: 'query', queryId: query.id, ...(query.callId ? { callId: query.callId, instanceId: query.instanceId } : {}) },
      { scope: query.scope, query: args.query, ids: query.ids, ...(query.witnessCallId ? { callId: query.witnessCallId } : {}), ...(query.from !== undefined ? { from: query.from } : {}), ...(query.to !== undefined ? { to: query.to } : {}) }, 'query', { id: member.id, role: member.role });
    return { queryId: query.id, status: 'searching' };
  }

  async search(root, member, args) {
    const query = this.queryFor(root, member);
    const scope = args.scope ?? query.scope;
    if (query.scope !== 'all' && scope !== query.scope) throw new Error(`Clerk query scope '${scope}' is not allowed for this assignment; only '${query.scope}' is covered.`);
    const results = [];
    // "all" never scans session history: task recall uses clerk_task_search on
    // archived summaries, and raw evidence is read by exact receipt only.
    for (const kind of scope === 'all' ? ['modules', 'skills', 'documents', 'tools'] : [scope]) {
      if (kind === 'witness') {
        if (!root.history) throw new Error('Native history query service unavailable');
        const call = root.registry.callRecord(args.callId ?? query.witnessCallId);
        // One call can have several reviewed work rounds done by different seats
        // (e.g. merge by analyst-1, briefing by analyst-2). Read every durable
        // witness, not only the latest, so the caller can audit the whole call.
        const seen = new Set();
        const witnesses = [];
        for (const item of call.assignments ?? []) {
          if (item.operation !== 'work' || !item.witnessSessionId || seen.has(item.witnessSessionId)) continue;
          seen.add(item.witnessSessionId);
          witnesses.push({ taskId: item.taskId ?? null, sessionId: item.witnessSessionId });
        }
        if (!witnesses.length && call.witnessSessionId) witnesses.push({ taskId: call.taskId ?? null, sessionId: call.witnessSessionId });
        if (!witnesses.length) throw new Error('This call has no durable witness session');
        for (const witness of witnesses.slice(0, 8)) {
          const receipt = await root.history.searchSession({ sessionId: witness.sessionId, query: args.query ?? query.query,
            ...(query.from !== undefined ? { from: query.from } : {}), ...(query.to !== undefined ? { to: query.to } : {}) });
          query.historyReceipts ??= []; query.historyReceipts.push(receipt.receiptId); results.push(receipt);
        }
      } else if (kind === 'history') {
        if (!root.history) throw new Error('Native history query service unavailable');
        const receipt = await root.history.search({ query: args.query ?? query.query, ...(query.from !== undefined ? { from: query.from } : {}), ...(query.to !== undefined ? { to: query.to } : {}) });
        query.historyReceipts ??= []; query.historyReceipts.push(receipt.receiptId); results.push(receipt);
      } else {
        const receipt = await root.discovery.query({ kind, query: args.query ?? query.query, ids: query.ids });
        query.receipts.push(receipt.receiptId); results.push(receipt);
      }
    }
    return results.length === 1 ? results[0] : { results };
  }

  async read(root, member, args) {
    const query = this.queryFor(root, member);
    if (query.scope !== 'all' && args.kind !== query.scope) throw new Error(`Clerk read kind '${args.kind}' is not allowed for this assignment; only '${query.scope}' is covered.`);
    const page = await root.discovery.read({ kind: args.kind, ref: args.reference, ...(args.receiptId ? { receiptId: args.receiptId } : {}), offset: args.offset ?? 0, limit: args.limit ?? 4000 });
    if (!query.receipts.includes(page.receiptId)) query.receipts.push(page.receiptId);
    return page;
  }

  historyRead(root, member, args) {
    const query = this.queryFor(root, member);
    if (!['all', 'history', 'witness'].includes(query.scope) || !root.history) throw new Error('History read requires a history or witness query');
    // Exact references the query already addressed are readable directly. This
    // is how a Clerk follows `ids` from its assignment without guessing receipts.
    const exact = (query.ids ?? []).some(id => {
      const [sessionId, seq] = String(id).split('#');
      return sessionId === args.sessionId && Number(seq) === args.seq;
    });
    if (exact) return root.history.readExact({ sessionId: args.sessionId, seq: args.seq,
      offset: args.offset ?? 0, limit: args.limit ?? 4000 });
    if (!query.historyReceipts?.includes(args.receiptId)) {
      throw new Error('History receipt was not issued in this query. Call clerk_search first and use the receiptId and card refs it returns; refs and receipts from earlier queries are invalid.');
    }
    try { return root.history.read(args); }
    catch (error) {
      const receipt = root.history.receipt(args.receiptId);
      const refs = (receipt.cards ?? []).slice(0, 12).map(card => `${card.sessionId}#${card.seq}`);
      throw new Error(`${error.message}. Readable refs in this receipt: ${refs.join(', ') || '(none)'}. Only cards returned in this query's pages are readable.`);
    }
  }

  taskSearch(root, member, args) {
    const query = this.queryFor(root, member);
    const text = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
    const since = Number.isSafeInteger(args.since) ? args.since : (Number.isSafeInteger(query.from) ? query.from : 0);
    // In-flight tasks are searchable too: an audit of "what is happening now"
    // must not report an empty archive while the task is still active.
    const tasks = (root.context?.state?.tasks ?? []).filter(task => ['archived', 'active'].includes(task.state));
    const cards = [];
    for (const task of tasks) {
      if (since && Number(task.archivedAt ?? task.lastActivityAt ?? task.createdAt ?? 0) < since) continue;
      const summary = task.summary ?? null;
      const hay = [task.id, ...(task.callIds ?? []), ...(task.instanceIds ?? []), summary?.title, summary?.objective, ...(summary?.tags ?? []), summary?.outputs, ...(summary?.instanceAliases ?? []), ...(summary?.artifacts ?? [])]
        .filter(Boolean).join('\n').toLowerCase();
      if (text && !hay.includes(text)) continue;
      cards.push({ taskId: task.id, state: task.state, archivedAt: task.archivedAt ?? null, summary,
        callIds: [...(task.callIds ?? [])], instanceIds: [...(task.instanceIds ?? [])], summaryAvailable: Boolean(summary) });
    }
    const receipt = { receiptId: uid('task-receipt'), kind: 'tasks', cards,
      coverage: { complete: true, scanned: tasks.length, matches: cards.length, since: since || null,
        note: tasks.length ? null : 'No archived or active tasks in this root' } };
    query.taskReceipts ??= []; query.taskReceipts.push(receipt);
    return receipt;
  }

  taskRead(root, member, args) {
    const query = this.queryFor(root, member);
    const discovered = query.taskReceipts?.some(receipt => receipt.cards.some(item => item.taskId === args.taskId));
    if (!discovered) throw new Error('Task was not discovered in this query');
    const task = (root.context?.state?.tasks ?? []).find(item => item.id === args.taskId);
    if (!task) throw new Error('Unknown task');
    const callIds = new Set(task.callIds ?? []), instanceIds = new Set(task.instanceIds ?? []);
    const linkedCalls = (root.record.moduleCalls ?? []).filter(call => callIds.has(call.id));
    const rounds = linkedCalls.map(call => roundFor(root.ledger, call));
    const calls = linkedCalls.map(call => ({
      id: call.id, instanceId: call.instanceId, objective: call.objective, status: call.status, acceptance: call.acceptance,
      // Detailed recall needs the structured call result (for example the
      // per-file verdicts of a validation module), not only its prose summary.
      // These are already terminal, human-visible call records; reading them
      // never dispatches or replays work.
      ...(call.result ? { result: clone(call.result) } : {}),
    }));
    const instances = (root.record.moduleInstances ?? []).filter(instance => instanceIds.has(instance.id)).map(instance => ({
      id: instance.id, alias: instance.alias, status: instance.status, retiredAt: instance.retiredAt ?? null,
      ...(instance.moduleRef ? { moduleRef: clone(instance.moduleRef) } : {}), definitionHash: instance.definitionHash,
    }));
    const transcriptRefs = [];
    for (const turn of root.context?.state?.turns ?? []) {
      if (!(turn.taskIds ?? []).includes(task.id)) continue;
      for (const seq of turn.seqs ?? []) transcriptRefs.push({ sessionId: root.id, seq });
    }
    for (const round of rounds) if (round.boundAgentId) transcriptRefs.push({ sessionId: round.boundAgentId, seq: null });
    query.taskReads ??= [];
    if (!query.taskReads.includes(task.id)) query.taskReads.push(task.id);
    return {
      task: { id: task.id, state: task.state, createdAt: task.createdAt ?? null, archivedAt: task.archivedAt ?? null, summary: task.summary ?? null },
      calls, instances, rounds, transcriptRefs,
      coverage: { complete: Boolean(task.summary), summary: Boolean(task.summary), missing: task.summary ? [] : ['summary'] },
    };
  }

  report(root, member, args) {
    const runtime = this.runtime, query = this.queryFor(root, member), sources = args.sources ?? [];
    let status = args.status;
    const receipts = query.receipts.map(id => root.discovery.receipt(id));
    const historyReceipts = (query.historyReceipts ?? []).map(id => root.history.receipt(id));
    const taskReceipts = query.taskReceipts ?? [];
    const allReceipts = [...receipts, ...historyReceipts, ...taskReceipts];
    if (status === 'found') {
      if (!sources.length || sources.some(ref => ref.kind === 'task'
        ? !(query.taskReads ?? []).includes(ref.id)
        : ref.kind === 'history'
          ? !root.history?.validateSources(query.historyReceipts ?? [], [ref])
          : !receipts.some(receipt => receipt.sources.some(source => source.ref?.id === ref.id && source.ref?.revision === ref.revision && source.ref?.hash === ref.hash && source.readComplete)))) status = 'incomplete';
    } else if (status === 'not_found' && (!allReceipts.length || allReceipts.some(receipt => !receipt.coverage.complete || receipt.cards.length))) status = 'incomplete';
    query.result = { status, summary: args.summary, sources, coverage: allReceipts.map(receipt => receipt.coverage) };
    query.status = 'completed';
    if (query.ownerId === root.id) runtime.send(root, root.coordinator.row, member.id, { purpose: 'clerk-result', queryId: query.id, result: query.result });
    else {
      const owner = runtime.members.get(query.ownerId);
      runtime.enqueue(root, owner, query.resume, { objective: root.registry.callRecord(query.callId).objective, inputs: { clerkReport: query.result } });
    }
    return query.result;
  }
}

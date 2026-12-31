import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { clone } from '../store/canonical.js';
import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';

// Cold is a retention decision, not acceptance. A pending *root* result can
// still be accepted from the record after disposal; a child needs its caller.
function coldCallReady(root, call, calls, committed, pending) {
  if (!call || pending.has(call.id)) return false;
  if (call.status === 'cancelled' && call.promotion?.callId) {
    const original = committed.get(call.id);
    if (original?.status !== 'cancelled' || original.promotion?.callId !== call.promotion.callId) return false;
    const replacement = calls.get(call.promotion.callId);
    if (replacement?.status !== 'succeeded' || replacement.instanceId !== call.promotion.instanceId) return false;
    call = replacement;
  }
  if (call.status !== 'succeeded' || !call.result || pending.has(call.id) ||
      !(call.acceptance === 'accepted' || (call.ownerId === root.id && call.acceptance === 'pending'))) return false;
  const saved = committed.get(call.id);
  return saved?.status === 'succeeded' && saved.instanceId === call.instanceId && saved.ownerId === call.ownerId &&
    saved.acceptance === call.acceptance && isDeepStrictEqual(saved.result, call.result);
}

/** Instance-group lifecycle: subtree traversal, retirement and explicit reactivation. */
export class GroupService {
  constructor(runtime) { this.runtime = runtime; }

  subtree(root, instanceId, include = () => true) {
    const children = new Map();
    for (const instance of root.record.moduleInstances) {
      if (!instance.ownerGroupId || !include(instance)) continue;
      children.set(instance.ownerGroupId, [...(children.get(instance.ownerGroupId) ?? []), instance]);
    }
    const out = [], seen = new Set(), stack = [instanceId];
    while (stack.length) {
      const id = stack.pop();
      if (!id || seen.has(id)) continue;
      const instance = root.record.moduleInstances.find(item => item.id === id);
      if (!instance) continue;
      seen.add(id); out.push(instance);
      for (const child of children.get(id) ?? []) stack.push(child.id);
    }
    return out;
  }

  async retireCompleted(root, { minIdleMs = 0 } = {}) {
    if (!root?.context || root.agent?.status !== 'idle') return { retired: [], skipped: 'coordinator-not-idle' };
    if (minIdleMs > 0 && Date.now() - Number(root.record.updatedAt ?? 0) < minIdleMs) return { retired: [], skipped: 'recent-activity' };
    const { record } = root, state = root.context.state ?? {}, tasks = state.tasks ?? [];
    if (tasks.some(task => task.state === 'active' && !task.control?.cancelledAt && task.provisional === true && (task.callIds?.length ?? 0) === 0 && (task.instanceIds?.length ?? 0) === 0))
      return { retired: [], skipped: 'active-undispatched-task' };
    const liveIds = new Set(record.moduleInstances.filter(instance => instance.status !== 'retired').map(instance => instance.id));
    if (!liveIds.size) return { retired: [] };
    const calls = new Map(record.moduleCalls.map(call => [call.id, call]));
    const committed = new Map((root.store?.record?.moduleCalls ?? []).map(call => [call.id, call]));
    // A successful Host send whose checkpoint failed is still pending on disk.
    const pending = new Set([...(record.notifications ?? []), ...(root.store?.record?.notifications ?? [])]
      .filter(notice => notice.state === 'pending').map(notice => notice.callId));
    const held = new Set(state.pending ?? []);
    for (const id of state.pendingMessages ?? []) for (const taskId of state.messages?.[id] ?? []) held.add(taskId);
    for (const turn of state.turns ?? []) if (!turn.ended) for (const id of turn.taskIds ?? []) held.add(id);
    const queries = (record.queries ?? []).filter(query => !['completed', 'failed'].includes(query.status));
    for (const query of queries) for (const id of query.taskIds ?? []) held.add(id);
    const activeInstanceIds = new Set(), releasable = new Set();
    const collect = (task, target) => {
      for (const id of task.instanceIds ?? []) target.add(id);
      for (const callId of task.callIds ?? []) {
        const call = calls.get(callId);
        if (call) target.add(call.instanceId);
      }
    };
    for (const task of tasks) {
      if (!task.instanceIds?.some(id => liveIds.has(id)) && !task.callIds?.some(id => liveIds.has(calls.get(id)?.instanceId))) continue;
      const cold = task.state === 'active' && task.memory === 'cold' && !task.provisional && !task.control?.pausedAt && !task.pinned && !task.attention && task.finished !== false &&
        !record.paused && !record.userPaused && record.enabled !== false && !held.has(task.id) &&
        (task.callIds ?? []).every(id => coldCallReady(root, calls.get(id), calls, committed, pending));
      collect(task, task.state === 'archived' || task.control?.cancelledAt || cold ? releasable : activeInstanceIds);
    }
    if (!releasable.size) return { retired: [] };
    // Preflight the entire tree, including indirect references, before dispose
    // can revoke a single child. A stale cold label never overrides live work.
    const holdCall = id => { if (calls.has(id)) activeInstanceIds.add(calls.get(id).instanceId); };
    for (const id of pending) holdCall(id);
    for (const call of calls.values()) if ((call.status && !CALL_TERMINAL.has(call.status)) || (call.promotion && !call.promotion.callId)) holdCall(call.id);
    const seats = new Map();
    for (const seat of record.sessions ?? []) {
      seats.set(seat.id, seat.instanceId);
      const member = this.runtime.members?.get(seat.id);
      // Reviewer context reset is deferred until its *next* assignment; that
      // flag by itself does not imply an active turn.
      if (member?.busy || seat.isolationCallId || root.deferredWorkers?.has(seat.id)) activeInstanceIds.add(seat.instanceId);
    }
    const hold = (item, assignment = item.assignment) => {
      for (const id of [item.sessionId, item.from, item.to, item.ownerId]) if (seats.has(id)) activeInstanceIds.add(seats.get(id));
      for (const id of [item.instanceId, assignment?.instanceId, assignment?.targetInstanceId]) if (id) activeInstanceIds.add(id);
      for (const id of [item.callId, item.ownerCallId, assignment?.callId, assignment?.targetCallId]) holdCall(id);
    };
    for (const item of record.deliveries) if (DELIVERY_PENDING.has(item.state)) hold(item);
    // Escalation leaves a permanent audit row; follow the forwarded decision.
    const resolved = new Set(record.requests.filter(item => item.status === 'resolved').map(item => item.escalatedFrom).filter(Boolean));
    for (const item of record.requests) if (item.status === 'open' || (item.status === 'escalated' && !resolved.has(item.id))) hold(item);
    for (const query of queries) hold(query, query.resume);
    const retired = [], skippedGroups = [];
    const groups = record.moduleInstances.filter(instance => instance.status !== 'retired' && instance.ownerId === root.id
      && (!instance.ownerGroupId || instance.ownerGroupId === root.id || !liveIds.has(instance.ownerGroupId)));
    for (const group of groups) {
      if (root.agent.status !== 'idle') break;
      const subtree = this.subtree(root, group.id, item => item.status !== 'retired');
      if (!subtree.some(instance => releasable.has(instance.id))) continue;
      if (subtree.some(instance => activeInstanceIds.has(instance.id) || instance.pendingCall)) continue;
      if (subtree.some(instance => ['busy', 'creating'].includes(instance.status) || instance.activeCallIds?.length || instance.queuedCallIds?.length)) continue;
      try {
        await this.dispose(root, root.coordinator, group.id);
        retired.push(group.id);
      } catch (error) {
        skippedGroups.push({ instanceId: group.id, reason: error.message });
      }
    }
    return { retired, ...(skippedGroups.length ? { skippedGroups } : {}) };
  }

  // During recovery only a prefix of the seats has Host rows. Keep the full
  // descriptor set for reactivate(), but release only rows we actually own.
  async retireBlockedIdleGroup(root, descriptor) {
    const { record } = root;
    const group = record.moduleInstances.find(item => item.id === descriptor.instanceId);
    if (!group || group.ownerId !== root.id || group.status !== 'idle' || group.pendingCall ||
        group.activeCallIds?.length || group.queuedCallIds?.length ||
        record.moduleInstances.some(item => item.ownerGroupId === group.id && item.status !== 'retired')) return false;
    const seats = record.sessions.filter(item => item.instanceId === group.id);
    if (seats.some(item => item.isolationCallId)) return false;
    const ids = new Set(seats.map(item => item.id));
    const calls = new Set(record.moduleCalls.filter(call => call.instanceId === group.id).map(call => call.id));
    const related = item => ids.has(item.sessionId) || calls.has(item.callId) || calls.has(item.assignment?.callId) ||
      item.assignment?.instanceId === group.id || item.assignment?.targetInstanceId === group.id;
    if (record.deliveries.some(item => DELIVERY_PENDING.has(item.state) && related(item)) ||
        record.requests.some(item => item.status === 'open' && related(item))) return false;

    group.retiredSessions = clone(seats);
    root.registry.retire(group.id, root.id, `ROLE_WRITER_BUSY: ${descriptor.id}; reactivate after release`);
    for (const seat of seats) {
      const member = this.runtime.members.get(seat.id);
      if (member && member.rootId !== root.id) throw new Error('Foreign role during restore');
      await this.runtime.revokeMember(root, member ?? { id: seat.id });
    }
    return true;
  }

  async sessionExists(sessionId) {
    const runtime = this.runtime;
    const query = runtime.sessionQuery();
    const readers = ['readSurface', 'readSession', 'read'].filter(method => typeof query?.[method] === 'function');
    let checked = readers.length > 0;
    // A role whose context was reset after review can have an empty surface, and
    // the surface corpus may not index a retired role session even though its
    // persisted log exists. Existence, not a visible surface, is what atomic
    // reactivation requires; try the progressively lower-level reads before
    // declaring the session gone.
    for (const method of readers) {
      try {
        const value = await query[method](String(sessionId));
        value?.[Symbol.dispose]?.();
        if (value != null && value !== false) return true;
      } catch { /* try the next reader */ }
    }
    // A v4 log can be present while its surface corpus cannot replay it (for
    // example a version-specific decoder mismatch). Existence of the persisted
    // source is still enough for an atomic resume to attempt the Host resume.
    const persistence = runtime.sessionPersistence?.();
    if (persistence) {
      for (const method of ['statSource', 'stat', 'has', 'exists']) {
        if (typeof persistence[method] !== 'function') continue;
        checked = true;
        try {
          const value = await persistence[method](String(sessionId));
          if (value != null && value !== false) return true;
        } catch { /* try the next stat */ }
      }
    }
    return !checked; // With no probe available, resumeRole is authoritative.
  }

  async reactivate(root, member, args) {
    const runtime = this.runtime, owner = runtime.owner(root, member);
    let instanceId = args.instanceId;
    if (!instanceId && args.alias) {
      const matches = (root.record.moduleInstances ?? []).filter(item => item.alias === args.alias && item.status === 'retired' && item.ownerId === owner);
      if (matches.length !== 1) throw new Error(`alias "${args.alias}" must name exactly one retired instance owned by this caller; found ${matches.length}`);
      instanceId = matches[0].id;
    }
    if (!instanceId) throw new Error('instanceId or alias is required');
    const instance = root.registry.instance(instanceId, owner);
    if (instance.status !== 'retired') throw new Error('Instance is not retired');
    // Ownership survives alias reuse. Follow only edges retired together; legacy
    // records cannot prove membership, so resume just the explicit target.
    const batch = instance.retirementBatchId;
    const subtree = this.subtree(root, instanceId, item => typeof batch === 'string' && batch.length > 0 &&
      item.status === 'retired' && item.retirementBatchId === batch);
    const aliases = new Set(), sessionIds = new Set(root.record.sessions.map(seat => seat.id));
    const reason = args.reason || 'Task continuation';
    for (const item of subtree) {
      root.registry.reactivate(item.id, item.ownerId, reason, { checkOnly: true });
      const key = JSON.stringify([item.ownerId, item.alias]);
      if (aliases.has(key)) throw new Error(`Duplicate owner alias "${item.alias}" in retired group`);
      aliases.add(key);
      if (!Array.isArray(item.retiredSessions) || !item.retiredSessions.length)
        throw new Error(`Missing retired session descriptors for ${item.id}`);
      for (const seat of item.retiredSessions) {
        if (!seat?.id || seat.instanceId !== item.id || seat.isolationCallId || sessionIds.has(seat.id) || runtime.members.get(seat.id))
          throw new Error(`Invalid or occupied retired session for ${item.id}`);
        sessionIds.add(seat.id);
      }
    }
    const missingSessions = [];
    for (const item of subtree) {
      for (const descriptor of item.retiredSessions ?? []) {
        if (!await this.sessionExists(descriptor.id)) {
          missingSessions.push({ instanceId: item.id, position: descriptor.position, role: descriptor.role, sessionId: descriptor.id });
        }
      }
    }
    if (missingSessions.length) {
      return { status: 'resume_failed', instanceId, missingSessions,
        note: 'These sessions no longer exist; the group cannot be resumed atomically.' };
    }
    const resumed = [], records = [], snapshots = new Map();
    let current = null;
    try {
      for (const item of subtree) {
        for (const descriptor of item.retiredSessions) {
          current = { instanceId: item.id, position: descriptor.position, role: descriptor.role, sessionId: descriptor.id };
          const record = clone(descriptor); delete record.callId;
          records.push(record);
          const resumedMember = { ...clone(record), rootId: root.id, busy: false, submitted: false, assignment: null };
          if (resumedMember.role === ROLE.Agent) await runtime.prepareCapability(root, resumedMember);
          await runtime.prepareFixedContext(root, resumedMember);
          resumedMember.row = await runtime.resumeRole(root, resumedMember);
          resumed.push(resumedMember);
        }
      }
      // Do not publish any session until every Host row is ready. Recheck the
      // registry at commit, retaining the original objects for rollback.
      current = null;
      for (const item of subtree) {
        snapshots.set(item, { ...item });
        root.registry.reactivate(item.id, item.ownerId, reason);
      }
      root.record.sessions.push(...records);
      for (const seat of resumed) runtime.registerMember(seat);
      root.context?.link?.('instance', instanceId);
    } catch (error) {
      for (const [item, snapshot] of snapshots) {
        delete item.retirementHistory;
        Object.assign(item, snapshot);
      }
      const cleanupErrors = [];
      for (const seat of resumed.reverse()) {
        try {
          if (runtime.members.get(seat.id) === seat) await runtime.revokeMember(root, seat);
          else await seat.row?.dispose?.();
        } catch (failure) { cleanupErrors.push({ sessionId: seat.id, message: String(failure) }); }
      }
      const staged = new Set(records);
      root.record.sessions = root.record.sessions.filter(seat => !staged.has(seat));
      const failure = current
        ? { ...current, code: error.code ?? error.name ?? 'resume_failed', message: String(error.message ?? error) }
        : { code: 'resume_failed', message: String(error.message ?? error) };
      return { status: 'resume_failed', instanceId, missingSessions: [], errors: [failure, ...cleanupErrors],
        note: cleanupErrors.length ? 'Resume failed; Host cleanup reported errors.' : 'Resume failed; all newly resumed sessions were rolled back.' };
    }
    const ids = new Set(subtree.map(item => item.id));
    const sharedWith = (root.context?.state?.tasks ?? [])
      .filter(task => (task.instanceIds ?? []).some(id => ids.has(id))).map(task => task.id);
    return { status: 'idle', instanceId,
      subtree: subtree.map(item => ({ id: item.id, alias: item.alias, status: item.status })), sharedWith };
  }

  async dispose(root, member, instanceId, batchId = randomUUID()) {
    const runtime = this.runtime;
    const instance = root.registry.instance(instanceId, runtime.owner(root, member));
    if (instance.status === 'retired') return { instanceId, status: 'retired' };
    if (instance.pendingCall) throw new Error('A pending promotion must settle before group retirement');
    // A creating instance is only half-built while its provisioning delivery is
    // still in flight. A rejected or abandoned creation settles that delivery
    // (no sessions were admitted), so it must stay disposable; otherwise the
    // alias is held forever and the abandoned group accumulates as an orphan.
    const provisioningPending = id => root.record.deliveries.some(delivery => DELIVERY_PENDING.has(delivery.state)
      && (delivery.assignment?.instanceId === id || delivery.assignment?.targetInstanceId === id));
    const unsettled = item => item.status === 'busy' || (item.status === 'creating' && provisioningPending(item.id));
    const children = root.record.moduleInstances.filter(child => child.ownerGroupId === instanceId && child.status !== 'retired');
    if (unsettled(instance) || children.some(unsettled)) throw new Error('Settle calls and provisioning before group retirement');
    for (const child of children) await this.dispose(root, { ...member, id: child.ownerId, role: ROLE.Supervisor }, child.id, batchId);
    instance.retiredSessions = root.record.sessions
      .filter(session => session.instanceId === instanceId && !session.isolationCallId)
      .map(session => clone(session));
    root.registry.retire(instanceId, instance.ownerId, undefined, batchId);
    const retiredIds = new Set(runtime.instanceSessions(root, instanceId).map(session => session.id));
    for (const id of retiredIds) await runtime.revokeMember(root, runtime.members.get(id));
    return { instanceId, status: 'retired' };
  }
}

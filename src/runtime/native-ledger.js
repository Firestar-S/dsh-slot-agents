import { clone, sha256 } from '../store/canonical.js';
import { ALL_ROLES } from '../core/roles.js';
import { assert, object } from '../core/guards.js';

const TERMINAL = new Set(['completed', 'rejected', 'cancelled', 'superseded']);

/** Empty append-only signed task-ledger projection. These ledger tasks are role
 * handoff/audit records, not user tasks (see task-context.js). */
export function emptyLedger() {
  return { version: 1, actors: {}, tasks: {}, archived: {} };
}

const view = task => clone({
  id: task.id, ownerId: task.ownerId, revision: task.revision, hash: task.hash,
  definition: task.definition, status: task.status, boundAgentId: task.boundAgentId ?? null,
  dispatch: task.dispatch ?? null, result: task.result ?? null, cancellation: task.cancellation ?? null,
  signatures: task.signatures, reviews: task.reviews ?? [], approvalId: task.approvalId ?? null, dependencyApprovalIds: [],
  history: task.versions.map(({ revision, hash }) => ({ revision, hash })),
  ...(task.superseded ? { superseded: clone(task.superseded) } : {}),
});

/**
 * Native task ledger projection. It is deliberately a projection over the
 * single root record: every mutation is persisted by ModuleStore.save in the
 * same commit as instances, calls, deliveries and sessions.
 *
 * It keeps only the lifecycle operations used by the native runtime. Legacy
 * correction/plan/escalation/loads APIs are intentionally absent.
 */
export class NativeLedger {
  constructor(record) {
    assert(object(record) && typeof record.rootId === 'string', 'Native root record required');
    record.ledger ??= emptyLedger();
    assert(object(record.ledger) && record.ledger.version === 1, 'Unsupported native ledger');
    record.ledger.actors ??= {};
    record.ledger.tasks ??= {};
    record.ledger.archived ??= {};
    this.record = record;
    this.rootId = record.rootId;
  }

  validate() {
    const ledger = this.record.ledger;
    assert(object(ledger) && ledger.version === 1 && object(ledger.actors) && object(ledger.tasks) && object(ledger.archived), 'Invalid native ledger');
    for (const [id, actor] of Object.entries(ledger.actors)) {
      assert(actor?.id === id && ALL_ROLES.includes(actor.role), `Invalid ledger actor ${id}`);
    }
    for (const [id, task] of Object.entries(ledger.tasks)) {
      assert(task?.id === id && typeof task.ownerId === 'string' && object(task.definition), `Invalid ledger task ${id}`);
      assert(Number.isSafeInteger(task.revision) && task.revision >= 1 && /^[a-f0-9]{64}$/.test(task.hash), `Invalid ledger task identity ${id}`);
      assert(['draft', 'approved', 'dispatched', 'running', 'completed', 'rejected', 'cancelled', 'superseded', 'archived'].includes(task.status), `Invalid ledger task status ${id}`);
      assert(Array.isArray(task.versions) && task.versions.length > 0, `Invalid ledger task history ${id}`);
      assert(Array.isArray(task.signatures), `Invalid ledger task signatures ${id}`);
    }
    for (const [id, task] of Object.entries(ledger.archived)) assert(task?.id === id && task.archived === true, `Invalid archived task ${id}`);
    return true;
  }

  #task(id) {
    const task = this.record.ledger.tasks[id];
    if (!task) throw new Error('Unknown task');
    return task;
  }

  #actor(id) {
    const actor = this.record.ledger.actors[id];
    if (!actor) throw new Error(`Unknown actor ${JSON.stringify(id)}; registered: ${Object.keys(this.record.ledger.actors).join(', ') || '(none)'}`);
    return actor;
  }

  #current(task, token) {
    assert(object(token) && token.revision === task.revision && token.hash === task.hash, 'Stale task revision/hash');
  }

  #touch(task) { task.updatedAt = Date.now(); }

  getActor(id) { return clone(this.#actor(id)); }
  listActors() { return Object.values(this.record.ledger.actors).map(clone); }
  getTask(id) { return view(this.#task(id)); }
  listTasks() { return Object.values(this.record.ledger.tasks).map(view); }
  getArchived(id) { return this.record.ledger.archived[id] ? clone(this.record.ledger.archived[id]) : null; }
  listArchived() { return Object.values(this.record.ledger.archived).map(clone); }

  history(taskId) {
    const task = this.record.ledger.tasks[taskId] ?? this.record.ledger.archived[taskId];
    if (!task) throw new Error('Unknown task');
    return clone(task.history ?? task.versions?.map(({ revision, hash }) => ({ revision, hash })) ?? []);
  }

  async registerActor(input) {
    const actor = clone(input);
    assert(object(actor) && typeof actor.id === 'string' && actor.id && ALL_ROLES.includes(actor.role), 'Invalid actor');
    if (this.record.ledger.actors[actor.id]) throw new Error('Actor already registered');
    actor.rootId = this.rootId;
    this.record.ledger.actors[actor.id] = actor;
    return clone(actor);
  }

  async createTask(ownerId, { id, definition, approvalId = null } = {}) {
    const owner = this.#actor(ownerId);
    assert(typeof id === 'string' && id && !this.record.ledger.tasks[id] && !this.record.ledger.archived[id], 'Task id must be new');
    assert(object(definition) && typeof definition.objective === 'string' && object(definition.context), 'Invalid task definition');
    const body = clone(definition), hash = sha256(body);
    const task = {
      id, ownerId, definition: body, revision: 1, hash, status: owner.role === 'Coordinator' ? 'approved' : 'draft',
      boundAgentId: null, dispatch: null, result: null, cancellation: null, approvalId,
      signatures: owner.role === 'Coordinator'
        ? [{ rootId: this.rootId, taskId: id, revision: 1, hash, signerId: ownerId, role: 'Coordinator' }]
        : [],
      versions: [{ revision: 1, hash, definition: clone(body) }],
      createdAt: Date.now(), updatedAt: Date.now(),
    };
    this.record.ledger.tasks[id] = task;
    return view(task);
  }

  async reviewTask(reviewerId, taskId, token) {
    const task = this.#task(taskId);
    this.#current(task, token);
    assert(['approve', 'reject'].includes(token.verdict), 'Invalid verdict');
    task.reviews ??= [];
    task.reviews.push({
      signerId: reviewerId, revision: task.revision, hash: task.hash, verdict: token.verdict,
      clauses: clone(token.clauses ?? []), verificationFocus: clone(token.verificationFocus ?? []), at: Date.now(),
    });
    if (token.verdict === 'approve') {
      if (!task.signatures.some(item => item.revision === task.revision && item.hash === task.hash && item.signerId === reviewerId)) {
        task.signatures.push({ rootId: this.rootId, taskId, revision: task.revision, hash: task.hash, signerId: reviewerId, role: 'Reviewer', kind: 'review' });
      }
      if (['draft', 'rejected'].includes(task.status)) task.status = 'approved';
    } else if (task.status !== 'cancelled') task.status = 'rejected';
    this.#touch(task);
    return view(task);
  }

  /**
   * Deterministic approval by a named runtime policy. This is an audit record,
   * not a Reviewer verdict: it never claims independent model review.
   */
  async policyApprove(taskId, token, policy = {}) {
    const task = this.#task(taskId);
    this.#current(task, token);
    assert(typeof policy.id === 'string' && policy.id, 'Policy id required');
    if (!task.signatures.some(item => item.kind === 'policy-approval' && item.policyId === policy.id && item.revision === task.revision && item.hash === task.hash)) {
      task.signatures.push({ rootId: this.rootId, taskId, revision: task.revision, hash: task.hash,
        signerId: `policy:${policy.id}`, kind: 'policy-approval', policyId: policy.id, policyVersion: policy.version ?? 1, at: Date.now() });
    }
    if (['draft', 'rejected'].includes(task.status)) task.status = 'approved';
    this.#touch(task);
    return view(task);
  }

  /** Close an executing plan that reality invalidated. The record stays in the
   * ledger; only the assignment slot is released. */
  async supersedeTask(taskId, token, { reason = 'Plan superseded after execution-time divergence' } = {}) {
    const task = this.#task(taskId);
    this.#current(task, token);
    assert(['draft', 'approved', 'dispatched', 'running', 'completed'].includes(task.status), `Cannot supersede a ${task.status} task`);
    assert(typeof reason === 'string' && reason.trim(), 'Supersede reason required');
    task.status = 'superseded';
    task.superseded = { reason: reason.trim(), at: Date.now() };
    this.#touch(task);
    return view(task);
  }

  async bindTarget(ownerId, taskId, actorId) {
    const task = this.#task(taskId);
    assert(task.ownerId === ownerId, 'Exact owner required');
    this.#actor(actorId);
    assert(!task.dispatch, 'Task already dispatched');
    if (task.boundAgentId && task.boundAgentId !== actorId) throw new Error('Target already bound');
    task.boundAgentId = actorId;
    this.#touch(task);
    return view(task);
  }

  async dispatch(ownerId, taskId, token) {
    const task = this.#task(taskId);
    assert(task.ownerId === ownerId, 'Exact owner required');
    this.#current(task, token);
    if (task.dispatch) return clone(task.dispatch);
    assert(task.status === 'approved', 'Task is not dispatchable');
    const agentId = task.definition.agentId ?? task.boundAgentId;
    assert(typeof agentId === 'string' && agentId, 'Template must be bound to an exact agent');
    task.dispatch = { rootId: this.rootId, taskId, ownerId, agentId, revision: task.revision, hash: task.hash,
      definition: clone(task.definition), dispatchedAt: Date.now() };
    task.status = 'dispatched';
    this.#touch(task);
    return clone(task.dispatch);
  }

  async start(actorId, taskId, token) {
    const task = this.#task(taskId);
    this.#current(task, token);
    assert(task.dispatch?.agentId === actorId && ['dispatched', 'running'].includes(task.status), 'Not assigned runnable task');
    if (task.status === 'running') throw new Error('Task already started');
    task.status = 'running';
    this.#touch(task);
    return view(task);
  }

  async complete(actorId, taskId, token) {
    const task = this.#task(taskId);
    this.#current(task, token);
    assert(task.dispatch?.agentId === actorId && task.status === 'running', 'Not assigned running task');
    task.result = clone(token.result ?? null);
    task.status = 'completed';
    this.#touch(task);
    return view(task);
  }

  async cancelTask(taskId, { reason = 'Cancelled by user', actorId } = {}) {
    assert(typeof reason === 'string' && reason.trim(), 'Cancellation reason is required');
    if (this.record.ledger.archived[taskId]) {
      if (this.record.ledger.archived[taskId].finalStatus === 'cancelled') return clone(this.record.ledger.archived[taskId]);
      throw new Error('Archived task cannot be cancelled');
    }
    const task = this.#task(taskId);
    if (task.status === 'cancelled') return view(task);
    const previousStatus = task.status;
    task.status = 'cancelled';
    task.cancellation = { reason: reason.trim(), cancelledAt: Date.now(), previousStatus };
    if (actorId !== undefined) task.cancellation.actorId = actorId;
    this.#touch(task);
    return view(task);
  }

  async archiveTask(taskId) {
    if (this.record.ledger.archived[taskId]) return clone(this.record.ledger.archived[taskId]);
    const task = this.#task(taskId);
    assert(TERMINAL.has(task.status), 'Only a terminal task can be archived');
    const archived = view(task);
    archived.status = 'archived';
    archived.finalStatus = task.status;
    archived.archived = true;
    archived.archivedAt = Date.now();
    this.record.ledger.archived[taskId] = archived;
    delete this.record.ledger.tasks[taskId];
    return clone(archived);
  }
}

import { ROLE } from '../core/roles.js';
import { normalizeDisplayName } from '../core/names.js';
import { clone } from '../store/canonical.js';
import { isReadOnlyPosition, moduleLimits } from '../module/spec.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { defaultToolRegistry } from '../core/tool-registry.js';
import { isReadOnlyToolSet } from '../module/review-policy.js';
import { assignmentOperation } from './assignment-types.js';
import { workAssignments, assignmentForTask, openWorkAssignment } from './assignments.js';
import { businessOutputs, sourceInventory } from './model-projection.js';

const token = task => ({ revision: task.revision, hash: task.hash });

// The exception is one extra revision for the exact work item approved by
// the caller. Never reset the historical counter or edit the pinned module.
function revisionLimit(call, instance, taskId) {
  const limit = moduleLimits(instance.module).maxPlanRevisions;
  const used = call.planRevisions ?? 0;
  if (used < limit) return limit;
  const grant = call.planRevisionGrant;
  if (grant && grant.taskId === taskId && grant.atRevision === used && used === limit) return limit + 1;
  const next = grant || used > limit
    ? 'No further plan revision grants; submit_request with type clarification for a decision to stop or replace this call.'
    : "Ask the owner via submit_request({type:'plan-revision-budget',reason:...}) for one more revision.";
  throw new Error(`Plan revision budget exhausted (${used}/${limit + (grant ? 1 : 0)}). ${next}`);
}
// A work order is delivered verbatim (`steps` + `data`). Warn when it grows
// large, fail closed long before it can dominate the executor's context.
const WORK_ORDER_WARN = 32 * 1024;
const WORK_ORDER_LIMIT = 256 * 1024;
const WORK_ORDER_RESERVED = new Set(['objective', 'steps', 'constraints', 'acceptance', 'data']);
/** Data attached to a work order: explicit input.data plus every custom field. */
function workOrderData(input) {
  const extras = Object.fromEntries(Object.entries(input).filter(([key]) => !WORK_ORDER_RESERVED.has(key)));
  return { ...extras, ...(input.data ?? {}) };
}

/** Supervisor work rounds, staffing plans, acceptance and revision budgets. */
export class WorkPlanner {
  constructor(ports) { this.ports = ports; }

  /** The work round that holds this call's serial slot *because its result is
   * still unaccepted*. `openWorkAssignment` already covers planned/working/blocked
   * rounds; this covers the one state it treats as in-flight but which the seat
   * itself has released, so it is the only window a second round can slip through:
   * the Agent handed off (seat free, no longer executing) and the Supervisor has not
   * decided yet. An accepted round releases the slot; an unaccepted one does not,
   * because the next worker would build on output nobody has confirmed.
   *
   * `replacingTaskId` is the escape hatch for a Supervisor who decides to discard
   * that pending result instead of accepting it — without it the gate could strand
   * a call whose acceptance path is blocked by something else. */
  pendingAcceptanceWork(call, replacingTaskId = null) {
    const held = workAssignments(call).find(assignment => assignment.status === 'awaiting-work') ?? null;
    if (!held || (replacingTaskId && held.taskId === replacingTaskId)) return null;
    return held;
  }
  /** Explicitly discard a settled-but-unaccepted work result so a fresh round can be
   * planned. Same accounting as revise_work: the ledger task is superseded, one
   * plan-revision round is consumed, and the seat is released. Bounded by the module's
   * revision budget so "discard and retry" cannot become an infinite loop. */
  async discardPendingWork(root, member, call, instance, taskId) {
    const assignment = assignmentForTask(call, taskId);
    if (!assignment || assignment.operation !== 'work') throw new Error(`input.replacingTaskId must name a work assignment of this call: ${taskId}`);
    if (assignment.status !== 'awaiting-work') throw new Error(`input.replacingTaskId must name a result awaiting acceptance (${taskId} is ${assignment.status})`);
    revisionLimit(call, instance, taskId);
    const revisions = call.planRevisions ?? 0;
    const reason = 'Supervisor discarded the unaccepted result and replanned';
    await root.ledger.supersedeTask(taskId, token(root.ledger.getTask(taskId)), { reason });
    this.ports.setAssignmentStatus(root, call, assignment, 'superseded');
    assignment.superseded = { reason, at: Date.now(), adjustment: 'replaced by a fresh reviewed plan', replacedBy: null };
    call.planRevisions = revisions + 1;
    call.planHistory ??= [];
    call.planHistory.push({ revision: call.planRevisions, taskId, reason, adjustment: 'input.replacingTaskId', at: Date.now() });
    const seat = this.ports.member(assignment.workerId ?? assignment.targetAgentId);
    if (seat) { seat.busy = false; seat.submitted = false; seat.callId = null; seat.assignment = null; }
    return assignment;
  }
  assignmentSeat(root, member, instance, agentId, role) {
    const seat = this.ports.member(agentId);
    if (!seat || seat.instanceId !== instance.id || seat.role !== role || (role === ROLE.Agent && seat.supervisorId !== member.id)) {
      throw new Error(`target.agentId must name a ${role} seat of this instance`);
    }
    return seat;
  }
  /** Settled direct-child results, by id, for a work order that references them. */
  childResultRefs(root, call, ids) {
    return ids.map(id => {
      const child = root.record.moduleCalls.find(item => item.id === id);
      if (!child || child.parentCallId !== call.id) throw new Error(`input.childCallIds must name direct child calls of this call: ${id}`);
      if (!CALL_TERMINAL.has(child.status)) throw new Error(`Child call ${id} is not settled (${child.status}); wait for it before attaching its result`);
      if (child.status === 'succeeded' && child.acceptance !== 'accepted') throw new Error(`Child call ${id} is not accepted yet; accept_output it before attaching its result`);
      return { callId: child.id, status: child.status, acceptance: child.acceptance,
        ...(child.result?.summary ? { summary: child.result.summary } : {}),
        ...(child.result?.outputs ? { outputs: businessOutputs(child.result.outputs) } : {}),
        ...(child.result?.evidence?.length ? { evidence: child.result.evidence } : {}) };
    });
  }
  async planWork(root, member, call, instance, args, seat, input) {
    // The confirmation gate runs FIRST, because `awaiting-work` is also inside
    // openWorkAssignment's set: checking the generic rule first would make this gate
    // unreachable and report the wrong reason. Naming the pending task is an explicit
    // decision to discard that result, so it releases both checks at once — otherwise
    // the escape hatch would be swallowed by the generic rule it was meant to bypass.
    const replacing = typeof input.replacingTaskId === 'string' && input.replacingTaskId.trim() ? input.replacingTaskId : null;
    const held = this.ports.pendingAcceptanceWork(call, replacing);
    if (held) throw new Error(`Cannot plan another work round while ${held.taskId} awaits acceptance; accept_work it, or pass input.replacingTaskId to discard that result and replan`);
    const open = openWorkAssignment(call);
    if (open && !(replacing && open.taskId === replacing)) throw new Error('A work assignment is already planned or active; finish or reject it before planning another');
    if (seat.busy || seat.callId || seat.assignment) throw new Error('target Agent seat is not idle');
    if (!Array.isArray(input.steps) || !input.steps.length) throw new Error('work assignment requires input.steps');
    if (input.steps.some(step => typeof step === 'string' ? !step.trim() : (typeof step !== 'object' || step === null || Array.isArray(step)))) {
      throw new Error('work assignment input.steps must be nonempty strings or objects');
    }
    if (input.data !== undefined && (typeof input.data !== 'object' || input.data === null || Array.isArray(input.data))) throw new Error('work assignment input.data must be an object');
    // The work order is exactly what the planner wrote for this executor: the
    // reviewed steps plus any attached data (explicit input.data and every other
    // custom field). Scheduling-only fields stay out. Everything here is
    // delivered verbatim by dispatchWork, so a plan can no longer look accepted
    // while its payload is silently dropped.
    // Settled child results are attached by reference: the plan names the call
    // ids and the runtime injects the authoritative result, so a Supervisor never
    // has to paste large evidence into one fragile handoff payload.
    const refIds = Array.isArray(input.childCallIds) ? input.childCallIds : [];
    // `replacingTaskId` is scheduling intent, not work content: it names the result
    // this round discards. It stays out of the delivered work order.
    const { childCallIds: _ignoredChildCallIds, replacingTaskId: _ignoredReplacingTaskId, ...inputFields } = input;
    const data = workOrderData(inputFields);
    if (refIds.length) data.childResults = this.ports.childResultRefs(root, call, refIds);
    const inventory = refIds.length ? sourceInventory(data.childResults) : {};
    const orderBytes = Buffer.byteLength(JSON.stringify({ steps: input.steps, data, ...inventory }), 'utf8');
    if (orderBytes > WORK_ORDER_LIMIT) {
      throw new Error(`work order is ${orderBytes} bytes (limit ${WORK_ORDER_LIMIT}); split the work into smaller assignments or keep bulky evidence out of steps/data`);
    }
    if (orderBytes > WORK_ORDER_WARN) {
      root.record.workOrderWarnings ??= [];
      root.record.workOrderWarnings.push({ at: Date.now(), callId: call.id, bytes: orderBytes });
      if (root.record.workOrderWarnings.length > 50) root.record.workOrderWarnings.shift();
    }
    const position = seat.position;
    const candidate = { id: '__capability-preview', role: ROLE.Agent, instanceId: instance.id, position, ...(instance.module.positions[position] ? {} : { capability: this.ports.memberSpec(root, seat) }) };
    await this.ports.prepareCapability(root, candidate);
    const registry = root.toolRegistry ?? defaultToolRegistry;
    // The reviewed work order is the same seat/call ceiling the Host will mount
    // and guard: legacy readOnly plus all registered domain capability policies.
    const executionTools = this.ports.capabilityToolCeiling(root, seat, call);
    // Package scripts cannot attest to their own side effects. Never sign them
    // into a read-only work order or grant a read-only policy approval for one.
    const readOnly = isReadOnlyPosition(instance.module.positions[position] ?? candidate.capability, call.readOnly);
    const scripts = readOnly ? [] : (seat.packageTools ?? []).map(tool => tool.name);
    executionTools.push(...scripts);
    // A seat with no file tools must not be planned to read files: catch the
    // most common unexecutable plan here, before a Reviewer or the worker has
    // to discover it as a blocked work round.
    const mentionsNativeTool = step => /(^|[^a-z])(read|glob|grep|bash|write|edit)([^a-z]|$)/i.test(typeof step === 'string' ? step : JSON.stringify(step));
    if (!executionTools.length && input.steps.some(mentionsNativeTool)) {
      throw new Error('This Agent position has no file tools; the work order must be a text-only deliverable. Remove read/glob/grep/bash/write/edit instructions or target a seat that declares them.');
    }
    // A malformed replacement must not spend the one approved exception or
    // supersede a usable pending result before the work order is checked.
    if (replacing) await this.ports.discardPendingWork(root, member, call, instance, replacing);
    const work = await this.ports.task(root, member.id, ROLE.Agent, input.objective ?? call.objective, {
      operation: 'execute', instanceId: instance.id, callId: call.id, position, steps: input.steps, data, ...inventory,
      scope: args.scope ?? 'final', subgoal: args.subgoal ?? '',
      executionTools, inputs: call.inputs, contractHash: call.contractHash,
    }, { constraints: input.constraints ?? call.constraints, acceptance: input.acceptance ?? call.acceptanceCriteria });
    this.ports.rememberAssignment(call, { id: work.id, operation: 'work', status: 'planned', at: root.registry.now(), taskId: work.id, targetAgentId: seat.id, workerId: seat.id, position, scope: args.scope ?? 'final', ...(input.replacingTaskId ? { replacingTaskId: String(input.replacingTaskId) } : {}) });
    const gate = await this.ports.reviewGate(root, member, work, { callId: call.id, instanceId: instance.id, operation: 'work', workerId: seat.id, position },
      { bounds: { readOnlyTools: !scripts.length && isReadOnlyToolSet(executionTools, registry) } });
    return { ...gate, taskId: work.id, workerId: seat.id, delivered: { steps: input.steps.length, data: Object.keys(data) } };
  }
  async planHire(root, member, call, instance, args, seat, input) {
    if (!input.position || typeof input.position !== 'string') throw new Error('hire assignment requires input.position');
    const position = instance.module.positions[input.position];
    if (!position || position.role !== ROLE.Agent) throw new Error('hire position must name a declared Agent position');
    const displayName = normalizeDisplayName(input.displayName, 'input.displayName');
    const hire = await this.ports.task(root, member.id, ROLE.Provisioner, `Hire ${input.position}`, {
      operation: 'agent', hireOnly: true, ownerId: member.id, callId: call.id, instanceId: instance.id, position: input.position, reason: input.reason ?? '',
      ...(displayName ? { displayName } : {}),
    }, { constraints: [], acceptance: [] });
    this.ports.rememberAssignment(call, { id: hire.id, operation: 'hire', status: 'planned', at: root.registry.now(), taskId: hire.id, targetAgentId: seat.id, position: input.position });
    const gate = await this.ports.reviewGate(root, member, hire, { callId: call.id, instanceId: instance.id, operation: 'hire', targetAgentId: seat.id }, {});
    return { ...gate, taskId: hire.id };
  }
  async planRelease(root, member, call, instance, args, seat, input) {
    const subject = input.subjectAgentId ?? input.subject?.agentId;
    if (!subject) throw new Error('release assignment requires input.subjectAgentId');
    const target = this.ports.member(subject);
    if (!target || target.instanceId !== instance.id || target.role !== ROLE.Agent || target.supervisorId !== member.id) throw new Error('release subject must be an Agent seat of this instance');
    if (target.busy || target.callId || target.assignment) throw new Error('release subject must be idle with no assignment');
    if (!input.reason) throw new Error('release assignment requires input.reason');
    const task = await this.ports.task(root, member.id, ROLE.Provisioner, 'Release Agent seat', {
      operation: 'release', ownerId: member.id, callId: call.id, instanceId: instance.id, agentIds: [target.id], reason: input.reason,
    }, { constraints: [], acceptance: [] });
    this.ports.rememberAssignment(call, { id: task.id, operation: 'release', status: 'planned', at: root.registry.now(), taskId: task.id, targetAgentId: seat.id, subjectAgentId: target.id });
    const gate = await this.ports.reviewGate(root, member, task, { callId: call.id, instanceId: instance.id, operation: 'release', agentIds: [target.id], targetAgentId: seat.id }, {});
    return { ...gate, taskId: task.id, agentIds: [target.id] };
  }
  async plan(root, member, args) {
    const call = root.registry.callRecord(member.assignment.callId), instance = root.registry.instance(call.instanceId);
    if (call.reviewDeadlock && !member.assignment?.escalationGranted) {
      throw new Error(`Review rejections exhausted (${call.reviewDeadlock.rejections}/${call.reviewDeadlock.limit}). Call submit_request({type:'review-deadlock'}) to escalate to the owning Supervisor; do not keep submitting adapted plans.`);
    }
    const operation = assignmentOperation(args.operation);
    const targetAgentId = args.target?.agentId;
    if (!targetAgentId) throw new Error('Assignment target must include agentId');
    const input = args.input ?? {};
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Assignment input must be an object');
    // scope is a top-level submit_plan field. A model that nests it under input
    // silently gets the default "final", which changes review semantics and the
    // delivered work order. Fail closed instead of guessing.
    if (Object.hasOwn(input, 'scope')) throw new Error(`submit_plan scope belongs at the top level, not inside input; received input.scope=${JSON.stringify(input.scope)}`);
    // The registry owns the required payload keys; each plan handler keeps the
    // operation-specific semantic checks (array shape, string, reason, ...).
    const missing = operation.requiredInput.filter(name => input[name] === undefined);
    if (missing.length) throw new Error(`${args.operation} assignment requires ${missing.map(name => `input.${name}`).join(', ')}`);
    const seat = this.ports.assignmentSeat(root, member, instance, targetAgentId, operation.targetRole);
    return this.ports[operation.plan](root, member, call, instance, args, seat, input);
  }
  async acceptWork(root, member, args) {
    const call = root.registry.callRecord(member.assignment?.callId);
    const assignment = assignmentForTask(call, args.taskId);
    if (!assignment || assignment.operation !== 'work') throw new Error('Task is not a work assignment of this call');
    if (assignment.status === 'accepted' && args.decision === 'accept') {
      return { taskId: args.taskId, decision: 'accept', alreadyAccepted: true, phase: assignment.status };
    }
    if (assignment.status !== 'awaiting-work') throw new Error('No work result is waiting for acceptance');
    const instance = root.registry.instance(call.instanceId), limit = moduleLimits(instance.module).maxReviewRounds;
    if (args.decision === 'accept') {
      assignment.resultAccepted = true;
      this.ports.setAssignmentStatus(root, call, assignment, 'accepted');
      return { taskId: args.taskId, decision: 'accept', phase: assignment.status };
    }
    call.rejections = (call.rejections ?? 0) + 1;
    assignment.resultAccepted = false;
    this.ports.setAssignmentStatus(root, call, assignment, 'rejected');
    member.replanNeeded = { reason: 'work-rejected', feedback: args.reason ?? '' };
    return { taskId: args.taskId, decision: 'reject', escalationRequired: call.rejections >= limit, rejections: call.rejections, limit };
  }
  /**
   * A work assignment whose Agent found reality contradicts the plan. The old
   * assignment is superseded (not rejected, not completed), its seat is freed,
   * the divergence enters the plan history, and the Supervisor must submit a
   * fresh reviewed plan. Budget exhaustion forces escalation, not more churn.
   */
  async reviseWork(root, member, args) {
    if (member.role !== ROLE.Supervisor) throw new Error('Only the call Supervisor may revise a work assignment');
    const call = root.registry.callRecord(member.assignment?.callId), instance = root.registry.instance(call.instanceId);
    const assignment = assignmentForTask(call, args.taskId);
    if (!assignment || assignment.operation !== 'work') throw new Error('Task is not a work assignment of this call');
    if (assignment.status !== 'awaiting-decision') throw new Error('Only a work assignment blocked on a divergence can be revised');
    if (!assignment.divergence) throw new Error('Blocked work has no divergence record to revise against');
    if (call.reviewDeadlock) throw new Error(`Review rejections exhausted (${call.reviewDeadlock.rejections}/${call.reviewDeadlock.limit}); escalate with submit_request({type:'review-deadlock'}) instead of revising`);
    const maxPlanRevisions = revisionLimit(call, instance, args.taskId);
    const revisions = call.planRevisions ?? 0;
    const task = root.ledger.getTask(args.taskId);
    const reason = typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'Execution-time divergence';
    await root.ledger.supersedeTask(task.id, token(task), { reason });
    this.ports.setAssignmentStatus(root, call, assignment, 'superseded');
    assignment.superseded = { reason, at: Date.now(), adjustment: args.adjustment ?? '', divergence: clone(assignment.divergence) };
    call.planRevisions = revisions + 1;
    call.planHistory ??= [];
    call.planHistory.push({ revision: call.planRevisions, taskId: task.id, reason, adjustment: args.adjustment ?? '',
      divergence: clone(assignment.divergence), at: Date.now() });
    const seat = this.ports.member(assignment.workerId ?? assignment.targetAgentId);
    if (seat) { seat.busy = false; seat.submitted = false; seat.callId = null; seat.assignment = null; }
    const callTask = root.ledger.getTask(call.taskId);
    this.ports.enqueue(root, member, { purpose: 'call', callId: call.id, instanceId: instance.id, taskId: callTask.id, ...token(callTask) }, {
      objective: call.objective,
      inputs: { revisionRequired: { taskId: task.id, reason, adjustment: args.adjustment ?? '', divergence: clone(assignment.divergence),
        planRevisions: call.planRevisions, maxPlanRevisions } },
      constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract,
    });
    return { taskId: task.id, status: 'superseded', planRevisions: call.planRevisions, maxPlanRevisions };
  }
}

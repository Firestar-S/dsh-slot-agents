import { clone } from '../store/canonical.js';
import { ROLE } from '../core/roles.js';
import { defaultToolRegistry } from '../core/tool-registry.js';
import { isReadOnlyPosition, moduleLimits } from '../module/spec.js';
import { policyApprovalFor, stageOf } from '../module/review-policy.js';
import { agentToolDefinitions } from './agent-tools.js';
import { reviewMaterials } from './review-materials.js';

const token = task => ({ revision: task.revision, hash: task.hash });
/** Host-authored capability data, not another role's context or an authority grant. */
export function nativeToolContracts(root, names = []) {
  const registry = root.toolRegistry ?? defaultToolRegistry;
  const requested = new Set(names.filter(name => registry.has(name)));
  if (!requested.size) return [];
  let catalog = root.nativeToolCatalog;
  if (!catalog) {
    try { catalog = root.agent ? agentToolDefinitions(root.agent) : []; }
    catch { catalog = []; }
  }
  const contracts = catalog.filter(tool => requested.has(tool.name))
    .map(({ name, description, parameters }) => clone({ name, description, parameters }));
  // Worker-only Host tools need not appear in the Coordinator's own catalog.
  for (const name of requested) {
    const policy = registry.get(name);
    if (policy.source !== 'host') continue;
    const contract = contracts.find(tool => tool.name === name);
    const details = { effects: [...policy.effects], readOnly: policy.readOnly };
    if (contract) Object.assign(contract, details);
    else contracts.push({ name, description: policy.description, ...details });
  }
  return contracts;
}

export class ReviewService {
  constructor(ports) { this.ports = ports; }

  /** Port metadata for the review projection: names, declared types and carriers,
   * never inline secret values. This replaces the old all-or-nothing redaction. */
  inputsSummary(root, task, instance) {
    const values = task.definition.context?.inputs ?? {};
    const ports = instance?.module?.interface?.inputs ?? {};
    return Object.fromEntries(Object.entries(values).map(([name, value]) => {
      const kind = value?.kind ?? 'inline';
      return [name, { type: ports[name]?.type ?? null, kind,
        ...(kind === 'reference' ? { ref: clone(value.ref) } : {}),
        ...(kind === 'handle' ? { handleType: ports[name]?.type ?? null } : {}) }];
    }));
  }
  /** Ledger-derived progress for one call: never the Supervisor's own prose. */
  progressLedger(root, call) {
    const work = (call.assignments ?? []).filter(assignment => assignment.operation === 'work').map(assignment => {
      let summary = null;
      try { summary = root.ledger.getTask(assignment.taskId).result?.summary ?? null; } catch { /* archived task */ }
      return { taskId: assignment.taskId, position: assignment.position ?? null, status: assignment.status,
        ...(assignment.superseded ? { supersededReason: assignment.superseded.reason } : {}),
        ...(summary ? { summary: String(summary).slice(0, 400) } : {}) };
    });
    const children = root.record.moduleCalls.filter(child => child.parentCallId === call.id).map(child => ({
      callId: child.id, status: child.status, acceptance: child.acceptance,
      ...(child.result?.summary ? { summary: String(child.result.summary).slice(0, 400) } : {}),
    }));
    return { scope: call.scope ?? 'final', planRevisions: call.planRevisions ?? 0, reviewRejections: call.reviewRejections ?? 0,
      work, children, ...(call.planHistory?.length ? { adjustments: clone(call.planHistory) } : {}),
      ...(call.reviewFocus?.length ? { verificationFocus: clone(call.reviewFocus) } : {}) };
  }
  currentDivergence(call) {
    const assignment = (call.assignments ?? []).find(item => item.status === 'awaiting-decision' && item.divergence);
    if (assignment) return clone(assignment.divergence);
    return call.divergences?.length ? clone(call.divergences.at(-1)) : null;
  }
  async requestReview(root, supervisor, task, assignment, payload) {
    const reviewer = this.ports.roleMember(root, supervisor.instanceId, ROLE.Reviewer);
    if (!reviewer) throw new Error('Independent Reviewer unavailable');
    const call = root.registry.callRecord(assignment.callId);
    const instance = root.registry.instance(call.instanceId);
    const redact = definition => {
      const { inputs: _inputs, bindings: _bindings, ...context } = definition.context ?? {};
      return { ...definition, context };
    };
    const original = { objective: call.objective, constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract };
    const extra = { ...payload };
    if (extra.provisioning) extra.provisioning = redact(extra.provisioning);
    const definition = redact(task.definition);
    let target = instance;
    let entrySeat;
    if (assignment.operation === 'call') {
      const child = root.registry.callRecord(assignment.targetCallId);
      target = root.registry.instance(child.instanceId);
      const position = target.module.entry;
      const role = target.module.positions[position].role;
      const readOnly = isReadOnlyPosition(target.module.positions[position], child.readOnly);
      extra.childCallScope = { position, role, readOnly };
      if (child.isolation) {
        extra.childCallScope.isolation = clone(child.isolation);
        if (child.isolation.materials) extra.childCallScope.note = 'Only the material tool may explore these workspace paths, subject to declared read/glob/grep/read_image permissions. No unrestricted native tools.';
      }
      if (role === ROLE.Agent) {
        entrySeat = this.ports.instanceSessions(root, target.id).find(seat => seat.role === role && seat.position === position);
        if (!entrySeat) throw new Error('Child entry Agent unavailable for review');
        // Project the effective ceiling without mutating the signed call or granting tools.
        definition.context.executionTools = [...this.ports.nativeToolScope(root, entrySeat, child),
          ...(readOnly ? [] : (entrySeat.packageTools ?? []).map(tool => tool.name))];
      } else {
        extra.childCallScope.note = 'Supervisor delegates to its own team. This is not an Agent work order. Agent tools are checked in subsequent work reviews; empty direct contracts do not imply a text-only team.';
      }
    }
    const divergence = this.currentDivergence(call);
    const reviewInputs = { original, definition, subject: { taskId: task.id, ...token(task) }, ...extra,
      ...(assignment.operation === 'instantiate' ? { instantiateScope: {
        moduleRef: task.definition.context?.moduleRef ?? null,
        note: 'Instantiate review covers the exact module reference, bindings, composition and depth/seat limits only. The child objective/constraints/acceptance are carried by the call that invokes the instance; their absence on the instance definition is not objective-drift or constraint-violation.',
      } } : {}),
      stage: stageOf(assignment.operation),
      userFeedback: root.context?.feedbackForCall?.(call.id) ?? [],
      ...(assignment.operation === 'report' ? { reviewMaterials: reviewMaterials(root, call, definition.context) } : {}),
      inputsSummary: this.inputsSummary(root, task, target),
      progressLedger: this.progressLedger(root, call),
      ...(divergence ? { divergence } : {}),
      executionToolContracts: (() => {
        const executionTools = definition.context.executionTools ?? [];
        const workerId = assignment.workerId ?? assignment.targetAgentId;
        const seat = entrySeat ?? (workerId ? this.ports.member(workerId) : null);
        const packageContracts = (seat?.packageTools ?? [])
          .filter(tool => executionTools.includes(tool.name))
          .map(tool => ({ kind: 'package', name: tool.name, description: tool.description ?? '', parameters: tool.parameters ?? tool.schema ?? null }));
        return [...nativeToolContracts(root, executionTools), ...packageContracts];
      })() };
    this.ports.enqueue(root, reviewer, { ...assignment, purpose: 'review', taskId: task.id, ...token(task), ownerId: supervisor.id },
      { objective: 'Review the exact proposed work against its original call', inputs: reviewInputs }, 'call', { id: supervisor.id, role: ROLE.Supervisor });
  }
  /**
   * One gate for reviewed dispatch. A deterministic policy may sign the task
   * without a model Reviewer; every other assignment is sent to the bound
   * Reviewer. The returned status is what the planning tool reports back.
   */
  async reviewGate(root, member, task, assignment, payload = {}) {
    const call = root.registry.callRecord(assignment.callId);
    const instance = root.registry.instance(call.instanceId);
    const limits = moduleLimits(instance.module);
    const reviewAssignment = { ...assignment, purpose: 'review', taskId: task.id, ...token(task), ownerId: member.id };
    const policy = policyApprovalFor({ operation: assignment.operation, limits, bounds: payload.bounds });
    if (!policy) {
      await this.requestReview(root, member, task, assignment, payload);
      return { status: 'awaiting-review' };
    }
    await root.ledger.policyApprove(task.id, token(task), policy);
    await this.ports.settleApproved(root, reviewAssignment, { verdict: 'approve' });
    return { status: 'approved', policy: policy.id };
  }
}

import { ROLE } from '../core/roles.js';
import { clone } from '../store/canonical.js';
import { moduleLimits } from '../module/spec.js';
import { validateStageClauses } from '../module/review-policy.js';
import { normalizeInteractionPayload } from '../module/interaction.js';
import { assignmentForTask, openWorkAssignment } from './assignments.js';

const token = task => ({ revision: task.revision, hash: task.hash });

/** Model verdicts and policy approvals share the same post-signature dispatch. */
export class ReviewSettlement {
  constructor(ports) { this.ports = ports; }

  async review(root, member, args) {
    const a = member.assignment;
    if (a.purpose !== 'review') throw new Error('Not a review assignment');
    if (a.operation === 'call' && a.targetCallId) {
      const target = root.registry.callRecord(a.targetCallId);
      if (target.status !== 'validating') {
        // The reviewed call was cancelled or failed while this review was in
        // flight. Record nothing on it and end the turn with an honest status.
        return { verdict: null, status: 'late', targetCallId: target.id, targetStatus: target.status,
          note: 'The reviewed call is no longer awaiting review; no verdict was recorded. Report this to your Supervisor and do not retry.' };
      }
    }
    normalizeInteractionPayload('review', args);
    validateStageClauses(a.operation, args.blockingIssues ?? []);
    const task = root.ledger.getTask(a.taskId);
    if (args.verdict === 'approve' && a.operation === 'work') {
      const call = root.registry.callRecord(a.callId);
      const open = openWorkAssignment(call);
      if (open && open.taskId !== task.id) throw new Error('Another work assignment is already planned or active; finish or reject it before approving this plan');
      // Same confirmation gate as planWork, re-checked at approval. This is defence in
      // depth, not the primary rule: a plan admitted while the slot looked free could
      // otherwise be signed off after the previous result landed. The plan's own
      // replacingTaskId travels on the recorded assignment, so a legitimate discard is
      // still recognisable here.
      const held = this.ports.pendingAcceptanceWork(call, a.replacingTaskId ?? null);
      if (held && held.taskId !== task.id) throw new Error('A previous work result awaits acceptance; accept_work it or replan with input.replacingTaskId before approving this plan');
    }
    if (args.verdict === 'approve' && a.operation === 'report') {
      const call = root.registry.callRecord(a.callId);
      if (!call.pendingReport || call.pendingReport.taskId !== task.id) throw new Error('Report review no longer matches the pending report');
    }
    await root.ledger.reviewTask(member.id, task.id, { ...token(task), verdict: args.verdict,
      clauses: (args.blockingIssues ?? []).map(issue => issue.clause).filter(Boolean),
      verificationFocus: args.verificationFocus ?? [] });
    const finish = async result => {
      // Reviewers are intentionally stateless between assignments, but the reset
      // cannot run inside this handler. The Host appends the submit_review
      // tool/result only after the handler returns, so a replacement committed
      // here would shadow the assistant tool call while leaving that result behind
      // as an unmatched tool_result; every later request for the session would then
      // fail with "DeepSeek Messages tool result has no matching call". Defer the
      // reset to the next turn's pre-step, where the whole exchange is already
      // committed and can be retired as one contiguous range (see flushContextReset).
      member.contextResetPending = true;
      return result;
    };
    if (args.verdict === 'reject') return finish(await this.ports.settleRejected(root, a, args));
    if (args.verificationFocus?.length) {
      const call = root.registry.callRecord(a.callId);
      call.reviewFocus = [...(call.reviewFocus ?? []), ...args.verificationFocus.map(String)];
    }
    return finish(await this.ports.settleApproved(root, a, args));
  }
  /** Execute an approved dispatch. Shared by the model Reviewer and the
   * deterministic policy path so both take exactly the same runtime route. */
  async settleApproved(root, a, args = {}) {
    const task = root.ledger.getTask(a.taskId);
    if (a.operation === 'work') {
      const worker = this.ports.member(a.workerId);
      if (!worker || worker.busy || worker.callId) throw new Error('Approved worker seat is no longer idle');
      const call = root.registry.callRecord(a.callId);
      const assignment = assignmentForTask(call, task.id);
      if (!assignment) throw new Error('Work assignment index is missing');
      this.ports.setAssignmentStatus(root, call, assignment, 'working', { workerId: worker.id });
      try {
        await this.ports.prepareTools(root, worker, call.id);
        await this.ports.applyNativeToolScope(root, worker, call);
        await this.ports.dispatchWork(root, call, task, worker);
      } catch (error) {
        // A dispatch failure happens after the assignment is marked working and
        // the ledger task dispatched, so leaving it behind strands the call: the
        // Supervisor waits for a result no seat was ever asked to produce. Turn
        // the half-dispatched round into a recoverable blocked assignment.
        const failure = String(error?.message ?? error).slice(0, 500) || 'unknown dispatch failure';
        this.ports.setAssignmentStatus(root, call, assignment, 'awaiting-decision');
        assignment.divergence = {
          observed: `Work dispatch failed before the executor received the order: ${failure}`,
          expected: 'The reviewed work order is delivered to the declared worker seat.',
          impact: 'No worker turn started; the call cannot progress until the order is revised.',
          proposedAdjustment: 'Call revise_work on this task, then submit a corrected work plan.',
          evidenceRefs: [`dispatch:${call.id}/${task.id}`],
        };
        worker.busy = false; worker.submitted = false; worker.callId = null; worker.assignment = null;
        const supervisor = this.ports.member(a.ownerId);
        if (supervisor) {
          const callTask = root.ledger.getTask(call.taskId);
          this.ports.enqueue(root, supervisor, { purpose: 'call', instanceId: call.instanceId, callId: call.id, taskId: callTask.id, ...token(callTask) }, {
            objective: call.objective,
            inputs: { workBlocked: { workId: task.id, divergence: clone(assignment.divergence),
              note: 'Dispatch failed before delivery; revise this assignment and submit a corrected plan. Do not accept or replay it.' } },
            constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract,
          });
        }
        return { verdict: 'approve', dispatchFailed: true };
      }
    } else if (['hire', 'release', 'instantiate'].includes(a.operation)) {
      const target = a.operation === 'hire' ? { targetAgentId: a.targetAgentId }
        : a.operation === 'release' ? { targetAgentIds: a.agentIds }
          : { targetInstanceId: a.targetInstanceId };
      await this.ports.signedDelivery(root, root.ledger.getTask(task.id), this.ports.roleMember(root, a.instanceId, ROLE.Provisioner),
        { purpose: 'provision', callId: a.callId, instanceId: a.instanceId, ...target },
        { objective: task.definition.objective, inputs: task.definition.context });
    } else if (a.operation === 'call') {
      await this.ports.startApproved(root, root.registry.callRecord(a.targetCallId));
    } else if (a.operation === 'report') {
      return this.ports.finalizeReport(root, a);
    }
    return { verdict: 'approve' };
  }
  async settleRejected(root, a, args) {
    const task = root.ledger.getTask(a.taskId);
    const owner = this.ports.member(task.ownerId);
    const call = root.registry.callRecord(a.callId);
    call.reviewRejections = (call.reviewRejections ?? 0) + 1;
    const instance = root.registry.instance(call.instanceId), limits = moduleLimits(instance.module);
    const clauses = (args.blockingIssues ?? []).map(issue => issue.clause).filter(Boolean);
    // A rejected child invocation never executes; release its call slot rather
    // than leaving it validating forever and making a corrected call impossible.
    if (a.operation === 'call') {
      const child = root.registry.callRecord(a.targetCallId);
      root.registry.transition(child.id, child.ownerId, 'failed');
      root.monitor.stop(child);
      child.reviewFailure = { feedback: args.feedback ?? '', clauses, at: Date.now() };
      await this.ports.drainQueuedCalls(root);
    }
    if (a.operation === 'instantiate') {
      // A rejected instantiation must not leave a zombie `creating` instance.
      try {
        const rejectedInstance = root.registry.instance(a.targetInstanceId);
        if (rejectedInstance.status === 'creating') {
          root.registry.retire(rejectedInstance.id, rejectedInstance.ownerId, `Reviewer rejected instantiation: ${args.feedback ?? 'no reason given'}`);
        }
      } catch { /* already settled */ }
    }
    if (a.operation === 'report') call.pendingReport = null;
    const rejectedAssignment = assignmentForTask(call, task.id);
    if (rejectedAssignment) { this.ports.setAssignmentStatus(root, call, rejectedAssignment, 'rejected', { reviewClauses: clauses }); }
    const deadlock = call.reviewRejections >= limits.maxReviewRounds;
    if (deadlock) call.reviewDeadlock = { taskId: task.id, clauses, rejections: call.reviewRejections, limit: limits.maxReviewRounds, at: Date.now() };
    if (!owner) return { verdict: 'reject' };
    const callTask = root.ledger.getTask(call.taskId);
    const inputs = deadlock
      ? { reviewDeadlock: { taskId: task.id, clauses, rejections: call.reviewRejections, limit: limits.maxReviewRounds,
        escalation: 'Call submit_request({type:"review-deadlock"}) to escalate to the owning Supervisor; do not resubmit an adapted plan.' } }
      : { feedback: { ...args, clauses }, originalInputs: await this.ports.callProjection(root, a.callId, owner.position),
        ...(a.operation === 'call' ? { childCallId: a.targetCallId, childCallFailed: { callId: a.targetCallId, reason: 'review-rejected', feedback: args.feedback ?? '', clauses } } : {}) };
    this.ports.enqueue(root, owner, { purpose: 'call', callId: a.callId, instanceId: a.instanceId, taskId: call.taskId, ...token(callTask) },
      { objective: deadlock ? 'Review rejections exhausted; escalate instead of resubmitting' : 'Revise rejected work without replaying it', inputs });
    return { verdict: 'reject' };
  }
}

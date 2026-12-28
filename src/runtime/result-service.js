import { ROLE } from '../core/roles.js';
import { clone, canonical } from '../store/canonical.js';
import { verifiedReaders } from './parallel-read.js';
import { moduleLimits } from '../module/spec.js';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { normalizeInteractionPayload } from '../module/interaction.js';
import { normalizeOutputs } from '../module/ports.js';
import { workAssignments, assignmentForTask, unsettledWorkAssignments } from './assignments.js';
import { ModuleInstances } from './module-instances.js';
import { businessOutputs, sourceInventory } from './model-projection.js';
import { reportNotes } from './delivery-view.js';

const token = task => ({ revision: task.revision, hash: task.hash });
// Reports and executor results have a second, semantic ceiling: a small typed
// envelope plus references. These are checked before normalization so the model
// gets a concrete compaction instruction, not a generic contract error.
const REPORT_OUTPUT_LIMIT = 4 * 1024;
const COMPACT_REPORT_LIMIT = 8 * 1024;
// Work results may carry a full checklist or merge summary; keep the hard report
// envelope tighter while allowing a legitimate result a little more room.
const COMPACT_RESULT_LIMIT = 12 * 1024;
const RESULT_OUTPUT_LIMIT = 8 * 1024;
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value ?? {}), 'utf8');

/** Executor handoffs and report verification converge on one caller notification. */
export class ResultService {
  constructor(ports) { this.ports = ports; }

  /** Settled direct-child results travel with the parent report, so a caller that
   * receives the report can always deliver what the Supervisor was given. */
  childCallAttachments(root, call, explicitIds = null) {
    const children = (root.record.moduleCalls ?? []).filter(child => child.parentCallId === call.id);
    const selected = Array.isArray(explicitIds) && explicitIds.length
      ? explicitIds.map(id => {
          const child = children.find(item => item.id === id);
          if (!child) throw new Error(`submit_report childCallIds must name direct child calls of this call: ${id}`);
          if (!CALL_TERMINAL.has(child.status)) throw new Error(`Child call ${id} is not settled (${child.status}); wait for it before reporting`);
          return child;
        })
      : children.filter(child => CALL_TERMINAL.has(child.status));
    return selected.map(child => ({
      callId: child.id, instanceId: child.instanceId, status: child.status, acceptance: child.acceptance,
      ...(child.result?.summary ? { summary: child.result.summary } : {}),
      ...(child.result?.outputs ? { outputs: businessOutputs(child.result.outputs) } : {}),
      ...(child.result?.evidence?.length ? { evidence: clone(child.result.evidence) } : {}),
      ...(child.result?.artifacts?.length ? { artifacts: clone(child.result.artifacts) } : {}),
    }));
  }
  /** Accepted work results attached to a report by reference. This is the
   * work-result counterpart of childCallIds: the Supervisor can submit a short
   * synthesis and let the runtime carry the already-reviewed stage outputs,
   * instead of pasting them into one fragile tool-call payload. */
  workTaskAttachments(root, call, explicitIds = null) {
    if (explicitIds === undefined || explicitIds === null) return [];
    if (!Array.isArray(explicitIds)) throw new Error('submit_report workTaskIds must be an array of task ids');
    const seen = new Set();
    return explicitIds.map(id => {
      if (typeof id !== 'string' || !id.trim()) throw new Error('submit_report workTaskIds must be nonempty strings');
      if (seen.has(id)) throw new Error(`submit_report workTaskIds contains a duplicate: ${id}`);
      seen.add(id);
      const assignment = assignmentForTask(call, id);
      if (!assignment || assignment.operation !== 'work') throw new Error(`submit_report workTaskIds must name work assignments of this call: ${id}`);
      if (assignment.status !== 'accepted') throw new Error(`Work assignment ${id} is not accepted (${assignment.status}); accept_work it before attaching its result`);
      const result = root.ledger.getTask(id)?.result;
      if (!result) throw new Error(`Work assignment ${id} has no recorded result`);
      return { taskId: id, operation: 'work', status: assignment.status, scope: assignment.scope ?? null,
        ...(result.summary ? { summary: result.summary } : {}),
        ...(result.outputs ? { outputs: businessOutputs(result.outputs) } : {}),
        ...(result.evidence?.length ? { evidence: clone(result.evidence) } : {}),
        ...(result.artifacts?.length ? { artifacts: clone(result.artifacts) } : {}) };
    });
  }
  /** Keep executor results small and typed. A single object output port may use
   * the compact `result` shorthand: outputs:{} plus result:{summary,findings,...}.
   * Long evidence belongs in artifacts/evidence references, not in one JSON blob. */
  executorOutputs(args, ports, label = 'submit_result') {
    if (args.result !== undefined) {
      if (args.outputs && Object.keys(args.outputs).length) throw new Error(`${label} accepts either outputs or result, not both`);
      const names = Object.keys(ports);
      if (names.length !== 1 || ports[names[0]].type !== 'object') throw new Error(`${label} result shorthand requires exactly one object output port`);
      const bytes = jsonBytes(args.result);
      if (bytes > COMPACT_RESULT_LIMIT) throw new Error(`${label} result is ${bytes} bytes; keep the compact result under ${COMPACT_RESULT_LIMIT} bytes and cite artifacts/evidence instead of pasting long text`);
      return { [names[0]]: args.result };
    }
    const bytes = jsonBytes(args.outputs);
    if (bytes > RESULT_OUTPUT_LIMIT) throw new Error(`${label} outputs is ${bytes} bytes; keep the typed result under ${RESULT_OUTPUT_LIMIT} bytes, use the compact result shorthand, or cite artifacts/evidence instead of pasting long text`);
    return args.outputs ?? {};
  }
  async result(root, member, args) {
    const a = member.assignment;
    if (a.purpose === 'call' && member.role === ROLE.Agent) return this.ports.entryResult(root, member, args);
    if (a.purpose !== 'execute') throw new Error('Not an execution assignment');
    // A retry round must not be reported as a clean first pass. The runtime knows how
    // many handoff retries this delivery took, so it records that fact on the settled
    // result itself — never dependent on the executor volunteering it. A disclosure that
    // contradicts the record is flagged, not rejected: rejecting here would strand a
    // worker whose only remaining tool is this one, and the Supervisor still sees both
    // numbers when it decides whether to accept the work.
    const undisclosedRetry = a.retried ? Number(a.retried) : 0;
    const claimedRetry = Number(args.provenance?.retried ?? 0);
    const retryUndisclosed = Boolean(undisclosedRetry) && !(claimedRetry >= undisclosedRetry);
    const call = root.registry.callRecord(a.callId), instance = root.registry.instance(call.instanceId), position = instance.module.positions[member.position] ?? member.capability;
    if (!position) throw new Error(`Unknown module position ${member.position}`);
    const status = args.status ?? 'succeeded';
    if (!['succeeded', 'blocked'].includes(status)) throw new Error('Invalid executor result status');
    const task = root.ledger.getTask(a.taskId);
    const supervisor = this.ports.instanceSessions(root, instance.id).find(candidate => candidate.role === ROLE.Supervisor && candidate.callId === call.id)
      ?? this.ports.roleMember(root, instance.id, ROLE.Supervisor);
    const input = root.ledger.getTask(call.taskId);
    if (!supervisor) throw new Error('Instance Supervisor unavailable');
    if (status === 'blocked') {
      // Executing the reviewed plan revealed that the plan itself is wrong. The
      // Agent says so as a typed terminal outcome instead of pretending success
      // or silently drifting; the Supervisor must revise, not accept.
      const divergence = args.divergence;
      if (!divergence) throw new Error('A blocked result requires divergence evidence');
      normalizeInteractionPayload('result', { status, outputs: {}, summary: args.summary ?? '', divergence });
      await root.ledger.complete(member.id, task.id, { ...token(task), result: { status: 'blocked', outputs: {},
        evidence: clone(args.evidence ?? []), artifacts: clone(args.artifacts ?? []), summary: args.summary ?? '', divergence: clone(divergence) } });
      const blocked = assignmentForTask(call, task.id);
      if (!blocked) throw new Error('Work assignment index is missing');
      this.ports.setAssignmentStatus(root, call, blocked, 'awaiting-decision');
      blocked.divergence = clone(divergence);
      blocked.witnessSessionId = member.id;
      call.divergences ??= [];
      call.divergences.push({ taskId: task.id, ...clone(divergence), at: Date.now() });
      const blockedSeat = this.ports.member(task.dispatch?.agentId);
      if (blockedSeat) { blockedSeat.lastCallId = call.id; blockedSeat.lastCallAt = Date.now(); blockedSeat.callId = null; }
      this.ports.enqueue(root, supervisor, { purpose: 'call', instanceId: instance.id, callId: call.id, taskId: input.id, ...token(input) }, {
        objective: call.objective,
        inputs: { workBlocked: { workId: task.id, divergence: clone(divergence), note: 'Call revise_work, then submit a fresh reviewed plan; do not accept or replay this work.' } },
        constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract,
      });
      return { taskId: task.id, status: 'blocked', awaiting: 'decision' };
    }
    const outputs = normalizeOutputs(position.outputs, this.ports.executorOutputs(args, position.outputs));
    // Resolve external inputs before committing the exact worker result. A
    // missing/corrupt reference cannot close work without a caller continuation.
    const originalInputs = await this.ports.callProjection(root, call.id, supervisor.position);
    await root.ledger.complete(member.id, task.id, { ...token(task), result: { status: 'succeeded', outputs, evidence: args.evidence ?? [], artifacts: args.artifacts ?? [], summary: args.summary ?? '',
      ...(undisclosedRetry || retryUndisclosed ? { provenance: { retried: undisclosedRetry,
        ...(args.provenance?.note ? { note: String(args.provenance.note) } : {}),
        ...(retryUndisclosed ? { undisclosure: `settled on retry attempt ${undisclosedRetry} while claiming ${claimedRetry}` } : {}) } } : {}) } });
    const assignment = assignmentForTask(call, task.id);
    if (!assignment) throw new Error('Work assignment index is missing');
    this.ports.setAssignmentStatus(root, call, assignment, 'awaiting-work');
    assignment.resultAccepted = false;
    assignment.witnessSessionId = member.id;
    // Retry facts are runtime diagnostics, recorded here from the retry ledger rather
    // than trusted from the executor's prose: when they leak into business outputs an
    // agent starts narrating its own scheduling history to the end user, and a reviewer
    // then judges the deliverable on that noise instead of its content.
    if (undisclosedRetry) { assignment.retried = undisclosedRetry; root.record.handoffWarnings ??= [];
      root.record.handoffWarnings.push({ at: Date.now(), sessionId: member.id, tool: 'submit_result', bytes: 0,
        note: `work settled after ${undisclosedRetry} handoff retry(ies)` }); }
    if (retryUndisclosed) { assignment.retryUndisclosed = true; root.record.handoffWarnings.push({ at: Date.now(), sessionId: member.id,
      tool: 'submit_result', bytes: 0, note: `executor claimed provenance.retried ${claimedRetry} on attempt ${undisclosedRetry}` }); }
    // The work round is settled on the seat side even before acceptance; the
    // seat is idle again and the next planned round may reuse it.
    const seat = this.ports.member(task.dispatch?.agentId);
    if (seat) { seat.lastCallId = call.id; seat.lastCallAt = Date.now(); seat.callId = null; }
    this.ports.enqueue(root, supervisor, { purpose: 'call', instanceId: instance.id, callId: call.id, taskId: input.id, ...token(input) }, {
      objective: call.objective, inputs: { workResult: root.ledger.getTask(task.id).result, workId: task.id, originalInputs }, constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract,
    });
    return { taskId: task.id, status: 'succeeded' };
  }
  /** A leaf module has no Supervisor: the entry Agent's result settles the call
   * directly against the module's output contract, then continues its caller. */
  async entryResult(root, member, args) {
    const call = root.registry.callRecord(member.assignment.callId), instance = root.registry.instance(call.instanceId);
    if (instance.module.entry !== member.position || instance.module.positions[member.position]?.role !== ROLE.Agent) throw new Error('Not an entry execution assignment');
    const task = root.ledger.getTask(member.assignment.taskId);
    if (args.status === 'blocked') {
      // A leaf module has no Supervisor to revise its plan. The blocked result is
      // recorded and handed to the owner, who must cancel or replace the call.
      const divergence = args.divergence;
      if (!divergence) throw new Error('A blocked result requires divergence evidence');
      normalizeInteractionPayload('result', { status: 'blocked', outputs: {}, summary: args.summary ?? '', divergence });
      await root.ledger.complete(member.id, task.id, { ...token(task), result: { status: 'blocked', outputs: {},
        evidence: clone(args.evidence ?? []), artifacts: clone(args.artifacts ?? []), summary: args.summary ?? '', divergence: clone(divergence) } });
      member.lastCallId = call.id; member.lastCallAt = Date.now(); member.callId = null;
      member.busy = false; member.assignment = null;
      call.divergences ??= []; call.divergences.push({ taskId: task.id, ...clone(divergence), at: Date.now() });
      // A blocked leaf call has no Supervisor to revise it. Make the failure
      // terminal so the caller is not left waiting on a running/paused ghost.
      // Failed calls cannot carry result outputs; the divergence and evidence
      // stay on the call record and in the parent's childBlocked notice.
      if (!CALL_TERMINAL.has(call.status)) root.registry.transition(call.id, call.ownerId, 'failed');
      await this.ports.drainQueuedCalls(root);
      const notified = this.ports.enqueueParentCall(root, call, { childCallId: call.id,
        childBlocked: { callId: call.id, status: 'failed', divergence: clone(divergence) } });
      if (!notified) {
        this.ports.send(root, root.coordinator.row, member.id, { purpose: 'entry-blocked', callId: call.id, instanceId: call.instanceId,
          note: 'The leaf entry Agent found reality contradicts the call; the call is now failed. Cancel or replace it explicitly.' });
      }
      return { callId: call.id, status: 'blocked', callStatus: 'failed' };
    }
    const outputs = { outputs: normalizeOutputs(call.outputContract, this.ports.executorOutputs(args, call.outputContract)), evidence: args.evidence ?? [], artifacts: args.artifacts ?? [], summary: args.summary ?? '' };
    const staged = new ModuleInstances(clone(root.record)).complete(call.id, outputs);
    await root.ledger.complete(member.id, task.id, { ...token(task), result: staged.result });
    try {
      root.registry.complete(call.id, outputs);
      root.monitor.stop(call);
      member.lastCallId = call.id; member.lastCallAt = Date.now(); member.callId = null;
    } catch (error) {
      // The signed ledger already records success. Never leave the mutable
      // registry silently disagreeing with it: pause and require reconciliation.
      root.record.paused = true;
      root.record.pauseReason = `Call result committed; lifecycle reconciliation required: ${error.message}`;
      await this.ports.save(root);
      throw error;
    }
    return this.notifyCaller(root, member, call);
  }
  async report(root, member, args) {
    const a = member.assignment, call = root.registry.callRecord(a.callId);
    if (member.role !== ROLE.Supervisor || call.instanceId !== member.instanceId) throw new Error('Not the call Supervisor');
    if (call.pendingReport) throw new Error('A final report is already awaiting independent verification; wait for the verdict');
    const work = workAssignments(call);
    if (work.filter(assignment => !['rejected', 'superseded'].includes(assignment.status)).some(assignment => root.ledger.getTask(assignment.taskId).status !== 'completed')) throw new Error('Cannot report before every work assignment completes');
    if (unsettledWorkAssignments(call).length) throw new Error('Cannot report before every work result is accepted');
    if (work.at(-1)?.status === 'rejected') throw new Error('Cannot report before a fresh work result; the latest work result was rejected');
    if (work.some(assignment => assignment.status === 'superseded') && !work.some(assignment => assignment.status === 'accepted')) throw new Error('Cannot report after a superseded plan; submit and accept a fresh work assignment');
    if (work.some(assignment => assignment.status === 'awaiting-decision')) throw new Error('Cannot report while work is blocked on an unresolved divergence; revise or escalate it first');
    const instance = root.registry.instance(call.instanceId), limits = moduleLimits(instance.module);
    let selected = args.childCallIds;
    if (instance.module.parallelRead) {
      selected = verifiedReaders(root, call, member.id);
      if (args.reportPath || (args.childCallIds && canonical([...args.childCallIds].sort()) !== canonical([...selected].sort())))
        throw new Error('parallelRead requires inline comparison and both selected childCallIds');
    } else {
      const children = root.record.moduleCalls.filter(child => child.parentCallId === call.id);
      if (children.some(child => !CALL_TERMINAL.has(child.status) || (child.status === 'succeeded' && child.acceptance !== 'accepted'))) throw new Error('Cannot report with active or unaccepted child calls');
    }
    if (root.record.requests.some(request => request.assignment?.callId === call.id && request.status === 'open')) throw new Error('Cannot report with an unresolved request');
    const unsettledDelivery = root.record.deliveries.find(delivery => delivery.callId === call.id && DELIVERY_PENDING.has(delivery.state) && delivery.id !== member.deliveryId);
    if (unsettledDelivery) throw new Error(`Cannot report with unsettled call deliveries: ${unsettledDelivery.id} is ${unsettledDelivery.state}${unsettledDelivery.state === 'queued' ? '; finish this turn and process it before reporting' : '; settle or abandon it first'}.`);
    // Child results are part of the deliverable, not optional prose: attach every
    // settled direct child (or the explicitly named subset) to the report itself.
    // The Coordinator can therefore always deliver them through inspect_call,
    // even when the Supervisor's own outputs only index or summarize them.
    const attachments = this.ports.childCallAttachments(root, call, selected);
    const workResults = this.ports.workTaskAttachments(root, call, args.workTaskIds);
    let outputsInput = args.outputs ?? {};
    let reportPath = args.reportPath;
    const outputBytes = jsonBytes(outputsInput);
    const hasReferences = Boolean((args.childCallIds ?? []).length || (args.workTaskIds ?? []).length || reportPath || args.report !== undefined);
    if (args.report !== undefined) {
      if (Object.keys(outputsInput).length) throw new Error('submit_report accepts either outputs or report, not both');
      if (jsonBytes(args.report) > COMPACT_REPORT_LIMIT) throw new Error(`submit_report report is ${jsonBytes(args.report)} bytes; keep the compact report under ${COMPACT_REPORT_LIMIT} bytes and use artifacts/evidence for long text`);
      const ports = Object.keys(call.outputContract);
      if (ports.length !== 1 || call.outputContract[ports[0]].type !== 'object') throw new Error('submit_report report shorthand requires exactly one object output port');
      outputsInput = { [ports[0]]: args.report };
    } else if (outputBytes > REPORT_OUTPUT_LIMIT) {
      throw new Error(hasReferences
        ? `submit_report outputs is ${outputBytes} bytes; keep outputs as a short summary and let workTaskIds/reportPath/childCallIds carry the full content`
        : `submit_report outputs is ${outputBytes} bytes; reports over ${REPORT_OUTPUT_LIMIT} bytes must use workTaskIds, reportPath, or childCallIds instead of inlining content`);
    }
    if (reportPath !== undefined) {
      if (outputsInput && Object.keys(outputsInput).length) throw new Error('submit_report accepts either non-empty outputs or reportPath, not both');
      const loaded = await this.ports.loadReportOutputs(root, reportPath);
      outputsInput = loaded.outputs; reportPath = loaded.path;
    }
    // Reject impossible outputs before asking for an independent post review.
    // Normalize once so the stored pending report and the final commit agree
    // with the declared contract (a single-port payload is auto-wrapped).
    const outputs = normalizeOutputs(call.outputContract, outputsInput);
    const artifacts = clone(args.artifacts ?? []);
    if (reportPath && !artifacts.some(item => (typeof item === 'string' ? item : item?.path ?? item?.file ?? item?.uri) === reportPath)) artifacts.push(reportPath);
    const notes = reportNotes(args);
    const reportArgs = { ...args, summary: args.summary || args.report?.summary || '', outputs, ...(artifacts.length ? { artifacts } : {}),
      ...(attachments.length ? { attachments } : {}),
      ...(workResults.length ? { workResults } : {}),
      ...(reportPath ? { reportPath } : {}) };
    if (limits.reviewMode === 'off') return this.ports.commitReport(root, member, call, reportArgs);
    const reportTask = await this.ports.task(root, member.id, ROLE.Reviewer, 'Verify final report', {
      operation: 'report', callId: call.id, instanceId: instance.id, objective: call.objective,
      outputs: clone(reportArgs.outputs ?? {}), evidence: clone(reportArgs.evidence ?? []), artifacts: clone(reportArgs.artifacts ?? []),
      summary: reportArgs.summary ?? '', ...notes, deviations: clone(reportArgs.deviations ?? []),
      referencePolicy: 'outputs may be a short summary. Settled work results (workResults), direct child-call results (childCallResults), and a reportPath artifact are valid delivery sources; do not require the same content to be duplicated in outputs.',
      ...(attachments.length ? { childCallResults: clone(attachments) } : {}),
      ...sourceInventory(attachments),
      ...(workResults.length ? { workResults: clone(workResults) } : {}),
      ...(reportPath ? { reportPath } : {}),
    }, { constraints: call.constraints, acceptance: call.acceptanceCriteria });
    call.pendingReport = { taskId: reportTask.id, at: Date.now(), args: { outputs: clone(reportArgs.outputs ?? {}),
      evidence: clone(reportArgs.evidence ?? []), artifacts: clone(reportArgs.artifacts ?? []), summary: reportArgs.summary ?? '', ...notes,
      deviations: clone(reportArgs.deviations ?? []), ...(attachments.length ? { attachments: clone(attachments) } : {}),
      ...(workResults.length ? { workResults: clone(workResults) } : {}), ...(reportPath ? { reportPath } : {}) } };
    await this.ports.reviewGate(root, member, reportTask, { callId: call.id, instanceId: instance.id, operation: 'report' }, {});
    return { callId: call.id, status: 'verifying', reportTaskId: reportTask.id };
  }
  /** Post-stage approval: the Reviewer signed the pending report. */
  async finalizeReport(root, a) {
    const call = root.registry.callRecord(a.callId);
    const pending = call.pendingReport;
    if (!pending || pending.taskId !== a.taskId) throw new Error('No pending report matches this review');
    const supervisor = this.ports.member(root.ledger.getTask(call.taskId).dispatch?.agentId)
      ?? this.ports.member(root.ledger.getTask(call.taskId).boundAgentId)
      ?? this.ports.member(call.ownerId);
    if (!supervisor) throw new Error('Call Supervisor unavailable for report settlement');
    call.pendingReport = null;
    return this.ports.commitReport(root, supervisor, call, pending.args);
  }
  /** Durable settlement of an already verified report. */
  async commitReport(root, member, call, args) {
    if (root.registry.instance(call.instanceId).module.parallelRead) {
      const current = verifiedReaders(root, call, member.id);
      if (canonical(args.attachments) !== canonical(this.ports.childCallAttachments(root, call, current))) throw new Error('parallelRead evidence changed during review');
    }
    // Stage full registry validation on detached data first. Commit the durable
    // signed ledger result before exposing success in the mutable call registry.
    const staged = new ModuleInstances(clone(root.record)).complete(call.id, args);
    const task = root.ledger.getTask(call.taskId);
    await root.ledger.complete(member.id, task.id, { ...token(task), result: staged.result });
    try {
      root.registry.complete(call.id, args);
      const committed = root.registry.callRecord(call.id);
      if (args.deviations?.length) committed.result = { ...committed.result, deviations: clone(args.deviations) };
      root.monitor.stop(call);
      const workers = this.ports.instanceSessions(root, call.instanceId).filter(worker => worker.role === ROLE.Agent && worker.callId === call.id);
      for (const worker of workers) {
        // Keep the seat alive and idle. A reviewed follow-up round reuses its
        // accumulated context; instance retirement is the only release.
        worker.busy = false; worker.submitted = false; worker.assignment = null;
        worker.lastCallId = call.id; worker.lastCallAt = Date.now();
        worker.callId = null;
      }
    } catch (error) {
      root.record.paused = true; root.record.pauseReason = `Call result committed; lifecycle reconciliation required: ${error.message}`;
      await this.ports.save(root);
      throw error;
    }
    return this.notifyCaller(root, member, call);
  }
  /** An entry result and a verified report both resume the immediate caller. */
  notifyCaller(root, member, call) {
    const owner = call.ownerId === root.id ? root.coordinator : this.ports.member(call.ownerId);
    if (owner?.role === ROLE.Supervisor && call.parentCallId) {
      const result = root.registry.callRecord(call.id).result;
      const parent = root.registry.callRecord(call.parentCallId);
      const input = root.ledger.getTask(parent.taskId);
      this.ports.enqueue(root, owner, {
        purpose: 'call', callId: parent.id, instanceId: parent.instanceId, taskId: input.id, ...token(input),
      }, { objective: parent.objective, inputs: { childCallId: call.id, result } });
    } else {
      root.record.notifications ??= [];
      // The call owns the result body. Commit just its reference alongside it;
      // only the post-commit outbox may notify the Coordinator.
      if (!root.record.notifications.some(item => item.callId === call.id)) {
        root.record.notifications.push({ callId: call.id, senderId: member.id, state: 'pending' });
      }
    }
    return { callId: call.id, status: 'succeeded', acceptance: 'pending' };
  }
}

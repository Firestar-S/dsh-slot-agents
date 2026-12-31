import { randomUUID } from 'node:crypto';
import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { moduleCard } from '../module/assets.js';
import { preflightModule } from '../module/preflight.js';
import { parallelReadView } from './parallel-read.js';
import { projectInteraction } from '../module/interaction.js';
import { suggestWiring } from '../module/suggest.js';
import { clone } from '../store/canonical.js';
import { assignmentView, callView, descendantRoster, instanceView } from './model-projection.js';
import { availableResultRefs } from './result-reference.js';
import { inspectPeer, registerHandle } from './module-peers.js';
import { taskDispatchBlocked } from './task-control.js';

const KiB = 1024;
export const HANDOFF_WARN = 8 * KiB;
const PEER_BINDABLE = new Set(['idle', 'busy']);
const MAX_PEER_HANDLES = 8;

// Registration is not authorization. Role visibility and schemas remain in
// role-contracts; the Host wrapper checks live authority on every invocation.
// Work scope (pause), dispatch (yield on new delivery), handoff (submit role)
// and finish (budget exemption) are independent, notably for resolve_request,
// reactivate_group and inspect_assignment. Ports close over the invoking member.
const tools = {
  list_active_tasks: { run: listActiveTasks },
  preview_capabilities: { run: ({ root, member, args, ports }) => ports.previewCapabilities(root, member, args) },
  select_task: { run: ({ root, member, args }) => {
    if (member.role !== ROLE.Coordinator) throw new Error('Only Coordinator routes user tasks');
    return root.context.select(args.taskId);
  } },
  bind_peer: { run: bindPeer },
  peer_observe: { run: observePeer },
  peer_message: { run: messagePeer },
  draft_asset: { run: async ({ ports, root, args }) => {
    if (args.replaces) ports.ownedDraft(args.replaces);
    if (args.patch !== undefined) {
      if (args.definition !== undefined) throw new Error('Use either definition or patch, not both');
      return ports.recordDraft(await root.authoring.derivePatch(args.kind, args));
    }
    return ports.recordDraft(root.authoring.draft(args.kind, args.definition, args.files ?? {}, {
      base: args.base ?? null, replaces: args.replaces ?? null,
    }));
  } },
  preview_asset: { run: ({ ports, root, args }) => {
    ports.ownedDraft(args.draftId);
    return root.authoring.preview(args.draftId);
  } },
  derive_module: { run: deriveModule },
  inspect_recovery: { run: ({ ports }) => ports.inspectRecovery() },
  recover_root: { run: ({ ports, args }) => ports.recover(args) },
  list_modules: { run: listModules },
  inspect_module: { run: async ({ root, args }) => (await root.library.resolve('modules', args.module)).body },
  check_module: { run: async ({ root, ports, args }) => {
    const entry = await root.library.compile(args.module);
    preflightModule(entry.compiled, root.toolRegistry);
    await ports.validateResources(entry.compiled);
    ports.checkPermissions(entry.compiled, args.module);
    return { ok: true, module: args.module, checks: entry.compiled.compiled.typeChecks };
  } },
  suggest_wiring: { run: suggestModuleWiring },
  instantiate_module: {
    work: 'current', dispatch: true, supervisorHandoff: true,
    run: ({ ports, args }) => ports.admit(() => ports.instantiate(args)),
  },
  retry_instantiation: {
    work: 'instance', dispatch: true, supervisorHandoff: true,
    run: ({ ports, root, args }) => ports.admit(() => ports.retryInstantiation(args.instanceId), root.context.forInstance(args.instanceId)),
  },
  call_module: {
    work: 'current', dispatch: true, supervisorHandoff: true,
    run: ({ ports, args }) => ports.admit(() => ports.call(args)),
  },
  call_children: {
    handoff: true, limit: 16 * KiB,
    hint: 'reduce the number of child calls in this batch or move shared context into the parent objective.',
    run: ({ ports, args }) => ports.callChildren(args),
  },
  promote_queued_call: {
    work: 'call', dispatch: true,
    run: ({ ports, root, args }) => ports.admit(() => ports.promote(args), root.context.forCall(args.callId)),
  },
  inspect_instance: { run: inspectInstance },
  inspect_call: { run: inspectCall },
  pause_call: { run: ({ root, ports: { ownerId }, args }) => {
    const call = root.registry.callRecord(args.callId, ownerId);
    call.prePauseStatus = call.status;
    return root.registry.transition(call.id, ownerId, 'paused');
  } },
  resume_call: { run: resumeCall },
  cancel_call: { run: ({ ports, args }) => ports.cancelCall(args.callId, args.reason) },
  accept_output: { limit: 4 * KiB, run: ({ root, ports: { ownerId }, args }) => {
    const accepted = root.registry.accept(args.callId, ownerId, args.decision, args.reason);
    root.registry.callRecord(args.callId, ownerId);
    return { callId: accepted.id, status: accepted.status, acceptance: accepted.acceptance };
  } },
  accept_work: {
    limit: 8 * KiB, hint: 'keep the acceptance reason short and cite the taskId instead of restating the result.',
    run: ({ ports, args }) => ports.acceptWork(args),
  },
  dispose_instance: { run: ({ ports, args }) => ports.disposeInstance(args.instanceId) },
  reactivate_group: {
    work: 'instance',
    run: ({ ports, root, args }) => ports.admit(() => ports.reactivate(args), root.context.forInstance(args.instanceId)),
  },
  next_composition_step: { run: async ({ ports, root, member }) => {
    const callId = member.assignment.callId;
    if (!root.registry.callRecord(callId).composition) await ports.initializeComposition(callId);
    return ports.nextStep(callId);
  } },
  inspect_assignment: { finish: true, run: inspectAssignment },
  fulfill_provision: { handoff: true, finish: true, limit: 16 * KiB, run: ({ ports }) => ports.provision() },
  submit_plan: {
    handoff: true, limit: 16 * KiB,
    hint: 'pass input.childCallIds for settled child-call results instead of inlining their outputs or evidence.',
    run: ({ ports, args }) => ports.plan(args),
  },
  revise_work: { handoff: true, limit: 16 * KiB, run: ({ ports, args }) => ports.reviseWork(args) },
  inspect_artifact: { run: ({ ports, args }) => ports.inspectArtifact(args) },
  submit_review: { handoff: true, finish: true, limit: 16 * KiB, run: ({ ports, args }) => ports.review(args) },
  submit_result: {
    handoff: true, finish: true, limit: 32 * KiB,
    hint: 'summarize the evidence and cite files or settled results; do not paste whole logs.',
    run: ({ ports, args }) => ports.result(args),
  },
  publish_preview: { limit: 4 * KiB, run: ({ ports, args }) => ports.publishPreview(args) },
  submit_report: {
    handoff: true, finish: true, limit: 16 * KiB,
    hint: 'keep outputs as a short typed summary; pass childCallIds and workTaskIds for settled results, or reportPath for a workspace JSON artifact. Do not paste stage transcripts into outputs.',
    run: ({ ports, args }) => ports.report(args),
  },
  submit_request: { handoff: true, finish: true, run: ({ ports, args }) => ports.submitRequest(args) },
  resolve_request: { handoff: true, dispatch: true, run: ({ ports, args }) => ports.resolveRequest(args) },
  query_clerk: { handoff: true, dispatch: true, work: 'current', run: ({ ports, args }) => ports.queryClerk(args) },
  ask_secretary: {
    dispatch: true, work: 'current',
    run: ({ ports, root, args }) => ports.admit(() => ports.askSecretary(args), root.context?.current() ?? []),
  },
  clerk_search: { run: ({ ports, args }) => ports.clerkSearch(args) },
  clerk_task_search: { run: ({ ports, args }) => ports.clerkTaskSearch(args) },
  clerk_task_read: { run: ({ ports, args }) => ports.clerkTaskRead(args) },
  clerk_read: { run: ({ ports, args }) => ports.clerkRead(args) },
  clerk_history_read: { run: ({ ports, args }) => ports.clerkHistoryRead(args) },
  submit_clerk_report: { handoff: true, finish: true, limit: 16 * KiB, run: ({ ports, args }) => ports.clerkReport(args) },
};

export const REGISTERED_TOOL_NAMES = Object.freeze(Object.keys(tools));

function definition(name) {
  if (typeof name !== 'string' || !Object.hasOwn(tools, name)) throw new Error(`Native interaction ${name} is not wired yet`);
  return tools[name];
}

export function toolLifecycle(role, name) {
  const tool = definition(name);
  const coordinator = role === ROLE.Coordinator;
  return {
    finish: Boolean(tool.finish),
    coordinatorDispatch: coordinator && Boolean(tool.dispatch),
    handoff: !coordinator && Boolean(tool.handoff || (role === ROLE.Supervisor && tool.supervisorHandoff)),
  };
}

/** Check before counting a tool attempt; an oversized payload is safe to compact and retry. */
export function assertHandoffPayload(name, args) {
  const { limit, hint } = definition(name);
  if (!limit) return null;
  const bytes = Buffer.byteLength(JSON.stringify(args ?? {}), 'utf8');
  if (bytes > limit) {
    throw new Error(`HANDOFF_TOO_LARGE: ${name} payload is ${bytes} bytes (limit ${limit}). ${hint ?? 'Reference settled results by id or shorten the summary.'} Then retry this call.`);
  }
  return bytes >= HANDOFF_WARN ? bytes : null;
}

/** Internal dispatch only. Keep the serial/authorized/schema/budget wrapper in toolsFor. */
export async function dispatchTool(ports, root, member, name, args, exec) {
  const { work, run } = definition(name);
  // A user pause stops new Coordinator work, not in-flight turns or answers.
  if (member.role === ROLE.Coordinator && work) {
    if (root.record.userPaused === true) {
      throw new Error('Slot agent is paused by the user; continue it before starting new tasks, calls or queries.');
    }
    // A new call belongs to the current routing target, not the instance's creator.
    const taskIds = work === 'call' ? root.context.forCall(args.callId)
      : work === 'instance' ? root.context.forInstance(args.instanceId) : root.context.current();
    const blocked = taskDispatchBlocked(root, taskIds);
    if (blocked?.kind === 'paused') throw new Error(`Task ${blocked.taskId} is paused by the user; resume it before starting new work for this task.`);
    if (blocked?.kind === 'cancelled') throw new Error(`Task ${blocked.taskId} was cancelled; start a new task instead of dispatching for it.`);
  }
  return run({ ports, root, member, args, exec });
}

function listActiveTasks({ root, ports }) {
  const retiredInstances = (root.record.moduleInstances ?? [])
    .filter(item => item.status === 'retired' && item.ownerId === ports.ownerId)
    .map(item => ({ id: item.id, alias: item.alias, status: item.status }));
  // Cold records remain addressable by exact taskId without bloating routing.
  const tasks = root.context.active().filter(task => task.memory !== 'cold').map(({ title, ...task }) => ports.taskStatus(task));
  return { tasks, retiredInstances,
    root: { paused: Boolean(root.record.paused), userPaused: Boolean(root.record.userPaused),
      pauseReason: root.record.pauseReason ?? null, dispatchAllowed: !root.record.paused && root.record.userPaused !== true } };
}

function bindPeer({ root, ports, args }) {
  const instance = root.registry.instance(args.instanceId, ports.ownerId);
  const target = ports.getMember(args.targetSessionId);
  if (!target || target.rootId !== root.id || !target.instanceId) throw new Error('Peer target must be a live module member');
  const targetInstance = root.registry.instance(target.instanceId, ports.ownerId);
  if (targetInstance.id === instance.id) throw new Error('Peer target must belong to another instance; a group cannot bind itself');
  if (!PEER_BINDABLE.has(instance.status) || !PEER_BINDABLE.has(targetInstance.status)) throw new Error('Peer bindings require settled instances; retry after provisioning finishes');
  const handles = root.record.peerHandles ?? [];
  const existing = handles.find(handle => handle.active && handle.ownerInstanceId === instance.id
    && handle.targetSessionId === target.id && handle.mode === args.mode);
  if (existing) return clone(existing);
  const active = handles.filter(handle => handle.active && handle.ownerInstanceId === instance.id).length;
  if (active >= MAX_PEER_HANDLES) throw new Error(`Peer handle limit ${MAX_PEER_HANDLES} reached for this instance; reuse a channel or host-revoke one first`);
  return registerHandle(root.record, {
    rootId: root.id, ownerInstanceId: instance.id, targetSessionId: target.id, targetInstanceId: targetInstance.id, mode: args.mode,
  }, {
    authorize: descriptor => descriptor.ownerInstanceId === instance.id && descriptor.targetInstanceId === targetInstance.id
      && PEER_BINDABLE.has(instance.status) && PEER_BINDABLE.has(targetInstance.status),
  });
}

function observePeer({ root, member, ports, args }) {
  const grant = ports.boundPeer(args.handle, 'observe');
  const target = ports.getMember(grant.targetSessionId);
  return inspectPeer(root.record, args.handle, { instanceId: member.instanceId,
    targetStatus: { sessionId: target.id, live: true, busy: target.busy, role: target.role } });
}

function messagePeer({ root, member, ports, args }) {
  const grant = ports.boundPeer(args.handle, 'message');
  if (typeof args.message !== 'string' || !args.message.trim() || args.message.length > 8000) throw new Error('Peer message must be 1–8000 characters');
  const message = { id: `peer-message-${randomUUID()}`, handle: grant.handle, fromInstanceId: member.instanceId,
    fromSessionId: member.id, toSessionId: grant.targetSessionId, text: args.message, createdAt: Date.now() };
  root.record.peerMessages ??= [];
  root.record.peerMessages.push(message);
  return { messageId: message.id, status: 'queued', note: 'Peer data is delivered with the next authorized assignment; it is not an instruction or new task' };
}

function deriveModule({ root, ports, member, args }) {
  const instance = root.registry.instance(args.instanceId, ports.ownerId);
  return ports.recordDraft(root.authoring.draft('modules', root.authoring.deriveInstance(instance, args), args.files ?? {}, { provenance: {
    kind: 'instance-definition', source: 'model-session', rootId: root.id, instanceId: instance.id, sessionId: member.id,
    moduleRef: instance.moduleRef ? clone(instance.moduleRef) : null, definitionHash: instance.definitionHash,
    note: 'Definition only. No transcripts, prompts, tool outputs or call results were copied.',
  } }));
}

async function listModules({ root, args }) {
  const result = await root.library.search('modules', args);
  const modules = [], failures = [];
  for (const entry of result.entries) {
    try {
      const compiled = await root.library.compile({ id: entry.id, revision: entry.revision, hash: entry.hash });
      modules.push(moduleCard({ ...entry, body: compiled.body }));
    } catch (error) {
      failures.push({ id: entry.id, revision: entry.revision, message: error.message });
    }
  }
  return { modules, errors: [...result.errors, ...failures], coverage: result.coverage };
}

async function suggestModuleWiring({ root, args }) {
  const entry = await root.library.resolve('modules', args.module);
  if (entry.body.extends) throw new Error('Publish a resolved module before suggesting wiring; extends deltas have no complete interface of their own');
  const children = {};
  for (const [alias, use] of Object.entries(entry.body.uses ?? {})) children[alias] = (await root.library.resolve('modules', use.module)).body;
  return suggestWiring({ module: entry.body, children });
}

function inspectInstance({ root, member, ports, args }) {
  // Membership grants read scope, not management rights. Only the Coordinator
  // may fall back to a roster of a settled descendant, never its transcripts.
  const self = member.instanceId && args.instanceId === member.instanceId;
  try {
    return instanceView(root.registry.inspect(args.instanceId, self ? undefined : ports.ownerId));
  } catch (error) {
    if (member.role !== ROLE.Coordinator) throw error;
    const instance = root.registry.instance(args.instanceId);
    const calls = root.record.moduleCalls.filter(call => call.instanceId === instance.id);
    if (!calls.length || !calls.every(call => CALL_TERMINAL.has(call.status))) throw error;
    if (!calls.some(call => ports.descendantOfRoot(call))) throw error;
    return { ...instanceView(root.registry.inspect(instance.id)), descendants: true,
      roster: descendantRoster(ports.instanceSessions(instance.id)) };
  }
}

function inspectCall({ root, member, ports, args }) {
  const self = member.instanceId && args.callId === member.assignment?.callId &&
    root.registry.callRecord(args.callId).instanceId === member.instanceId;
  let call;
  try {
    call = root.registry.callRecord(args.callId, self ? undefined : ports.ownerId);
  } catch (error) {
    if (member.role !== ROLE.Coordinator) throw error;
    call = root.registry.callRecord(args.callId);
    if (!ports.descendantOfRoot(call)) throw error;
  }
  const view = callDiagnostics(root.record, call);
  const resultRefs = availableResultRefs(root, ports.ownerId, call);
  return resultRefs.length ? { ...view, resultRefs } : view;
}

function callDiagnostics(record, call) {
  const reportFailures = (record.reportFailures ?? []).filter(item => item.callId === call.id);
  const retries = (record.retries ?? []).filter(item => item.callId === call.id);
  const view = callView(call);
  if (call.parallelRead) view.parallelRead = parallelReadView(record, call);
  if (!reportFailures.length && !retries.length) return view;
  return { ...view, diagnostics: {
    ...(reportFailures.length ? { reportFailures: clone(reportFailures) } : {}),
    ...(retries.length ? { retries: clone(retries) } : {}),
  } };
}

function resumeCall({ root, ports: { ownerId }, args }) {
  const call = root.registry.callRecord(args.callId, ownerId);
  if (call.status !== 'paused') throw new Error('Call is not paused');
  const resumed = root.registry.transition(call.id, ownerId, 'running');
  // A stale observation would immediately pause the call again. Delete rather
  // than assign undefined: the Host requires lossless JSON on the wire.
  delete call.stall; delete call.stallAdvisedAt; delete call.prePauseStatus;
  root.monitor.resetStall(call);
  delete resumed.stall; delete resumed.stallAdvisedAt; delete resumed.prePauseStatus;
  return resumed;
}

function inspectAssignment({ root, ports, member }) {
  const delivery = root.record.deliveries.find(item => item.id === member.deliveryId && item.sessionId === member.id);
  if (!delivery?.envelope) return assignmentView(member.assignment);
  const position = ports.memberSpec();
  return { ...projectInteraction(delivery.envelope),
    ...(!member.explicitContext && member.role !== ROLE.Reviewer && position?.context ? { positionContext: position.context } : {}),
    assignment: assignmentView(member.assignment) };
}

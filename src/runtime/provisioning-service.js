import { clone } from '../store/canonical.js';
import { ROLE } from '../core/roles.js';
import { createExecutionPlan } from '../module/execution-plan.js';
import { isReadOnlyPosition } from '../module/spec.js';
import { defaultToolRegistry } from '../core/tool-registry.js';

const token = task => ({ revision: task.revision, hash: task.hash });

/** Provisioning and reviewed dispatch. The runtime still owns authority and sessions. */
export async function provision(runtime, root, member) {
  const a = member.assignment, task = root.ledger.getTask(a.taskId), context = task.definition.context;
  if (context.operation === 'instantiate') {
    const instance = root.registry.instance(context.instanceId);
    if (instance.status !== 'creating') throw new Error('Instance creation already consumed');
    const plan = createExecutionPlan(instance.module, root.toolRegistry);
    let reviewer, provisioner, supervisor;
    const displayNameFor = position => position ? instance.module.positions[position]?.displayName ?? null : null;
    try {
      reviewer = plan.roles[ROLE.Reviewer] ? runtime.roleMember(root, instance.id, ROLE.Reviewer) ?? await runtime.createRole(root, { role: ROLE.Reviewer, ownerId: instance.ownerId, instanceId: instance.id, position: plan.roles.Reviewer, displayName: displayNameFor(plan.roles.Reviewer) }) : null;
      provisioner = plan.roles[ROLE.Provisioner] ? runtime.roleMember(root, instance.id, ROLE.Provisioner) ?? await runtime.createRole(root, { role: ROLE.Provisioner, ownerId: instance.ownerId, instanceId: instance.id, position: plan.roles.Provisioner, displayName: displayNameFor(plan.roles.Provisioner) }) : null;
      supervisor = plan.roles[ROLE.Supervisor] ? runtime.roleMember(root, instance.id, ROLE.Supervisor) ?? await runtime.createRole(root, { role: ROLE.Supervisor, ownerId: instance.ownerId, instanceId: instance.id, position: plan.roles.Supervisor, reviewerId: reviewer.id, provisionerId: provisioner.id, displayName: displayNameFor(plan.roles.Supervisor) }) : null;
      // The blueprint declares its seats; provisioning builds every declared
      // Agent position. Capability is instance-fixed, so no call is needed and
      // the tree is complete when the instance becomes idle.
      const seats = [];
      for (const [name, spec] of Object.entries(instance.module.positions)) {
        if (spec.role !== ROLE.Agent) continue;
        const existing = runtime.instanceSessions(root, instance.id).find(member => member.role === ROLE.Agent && member.position === name);
        seats.push(existing ?? await runtime.createRole(root, { role: ROLE.Agent, ownerId: supervisor?.id ?? instance.ownerId, instanceId: instance.id, position: name, displayName: spec.displayName ?? null }));
      }
      await root.ledger.complete(member.id, task.id, { ...token(task), result: { created: [{ instanceId: instance.id, supervisorId: supervisor?.id ?? null }, ...seats.map(seat => ({ agentId: seat.id, position: seat.position, ...(seat.displayName ? { displayName: seat.displayName } : {}) }))] } });
    } catch (error) {
      // Keep the instance retryable, but do not leave the delivery unconfirmed and
      // the root paused: record the real failure, settle the delivery and tell the
      // owner. Retry with retry_instantiation or create a new instance.
      instance.provisionFailures ??= [];
      instance.provisionFailures.push({ at: Date.now(), message: error.message, admittedSessionIds: runtime.instanceSessions(root, instance.id).map(session => session.id) });
      if (!['completed', 'cancelled', 'archived'].includes(task.status)) {
        await root.ledger.cancelTask(task.id, { reason: `Instantiation failed: ${error.message}`, actorId: root.id }).catch(() => {});
      }
      member.handoffFailure = `Instantiation failed: ${error.message}`;
      const delivery = root.record.deliveries.find(item => item.id === member.deliveryId);
      if (delivery) { delivery.state = 'cancelled'; delivery.failure = error.message; }
      runtime.send(root, root.coordinator.row, member.id, { purpose: 'instance-failed', instanceId: instance.id, alias: instance.alias, error: error.message,
        note: 'Instance stays in creating state and keeps any roles already admitted. Retry with retry_instantiation, or create a new instance.' });
      if (a.callId) runtime.resumeSupervisor(root, a.callId, { instanceFailed: { instanceId: instance.id, error: error.message } });
      await runtime.save(root);
      throw error;
    }
    instance.status = 'idle'; root.registry.bindRuntime(instance.id, { groupId: instance.id });
    const notice = { instanceId: instance.id, alias: instance.alias, status: 'idle' };
    if (instance.ownerId === root.id) {
      runtime.send(root, root.coordinator.row, member.id, { purpose: 'instance-ready', ...notice });
    } else {
      const caller = runtime.members.get(instance.ownerId), parent = root.registry.callRecord(a.callId), input = root.ledger.getTask(parent.taskId);
      runtime.enqueue(root, caller, { purpose: 'call', instanceId: parent.instanceId, callId: parent.id, taskId: input.id, ...token(input) }, { objective: parent.objective, inputs: { instanceReady: notice, originalInputs: await runtime.callProjection(root, parent.id, caller.position) } });
    }
    return { instanceId: instance.id, status: 'idle' };
  }
  if (context.operation === 'release') {
    const call = root.registry.callRecord(context.callId), instance = root.registry.instance(call.instanceId);
    const targets = (context.agentIds ?? []).map(id => {
      const target = runtime.members.get(id);
      if (!target || target.instanceId !== instance.id || target.role !== ROLE.Agent) throw new Error('Release target is not an Agent seat of this instance');
      if (target.busy || target.callId || target.assignment) throw new Error('Release target must be idle with no assignment');
      return target;
    });
    const released = [];
    instance.retiredSeats ??= [];
    for (const target of targets) {
      const descriptor = root.record.sessions.find(session => session.id === target.id);
      instance.retiredSeats.push({ ...clone(descriptor), retiredAt: Date.now(), reason: context.reason, finalStatus: 'retired' });
      await runtime.revokeMember(root, target);
      released.push({ agentId: target.id, position: target.position });
    }
    await root.ledger.complete(member.id, task.id, { ...token(task), result: { released } });
    const release = (call.assignments ?? []).find(item => item.taskId === task.id);
    if (release) { release.status = 'completed'; release.result = { released }; }
    const callTask = root.ledger.getTask(call.taskId);
    runtime.enqueue(root, runtime.members.get(context.ownerId), { purpose: 'call', instanceId: call.instanceId, callId: call.id, taskId: callTask.id, ...token(callTask) },
      { objective: call.objective, inputs: { releaseResult: { released } } });
    return { released };
  }
  if (context.operation === 'agent') {
    const call = root.registry.callRecord(context.callId), instance = root.registry.instance(call.instanceId);
    const positionSpec = instance.module.positions[context.position];
    try {
      let worker = runtime.instanceSessions(root, call.instanceId).find(candidate => candidate.role === ROLE.Agent && candidate.position === context.position && candidate.callId === call.id && !candidate.busy);
      if (!worker) worker = await runtime.createRole(root, { role: ROLE.Agent, ownerId: context.ownerId, instanceId: call.instanceId, position: context.position, callId: context.hireOnly ? null : call.id,
        displayName: context.displayName ?? positionSpec?.displayName ?? null });
      await root.ledger.complete(member.id, task.id, { ...token(task), result: { created: [{ agentId: worker.id, position: context.position, ...(worker.displayName ? { displayName: worker.displayName } : {}) }] } });
      const hire = (call.assignments ?? []).find(item => item.taskId === task.id);
      if (hire) { hire.status = 'completed'; hire.result = { agentId: worker.id, position: context.position, ...(worker.displayName ? { displayName: worker.displayName } : {}) }; }
      const callTask = root.ledger.getTask(call.taskId);
      runtime.enqueue(root, runtime.members.get(context.ownerId), { purpose: 'call', instanceId: call.instanceId, callId: call.id, taskId: callTask.id, ...token(callTask) },
        { objective: call.objective, inputs: { hireResult: { taskId: task.id, agentId: worker.id, position: context.position, ...(worker.displayName ? { displayName: worker.displayName } : {}) } } });
      return { agentId: worker.id, position: context.position, ...(worker.displayName ? { displayName: worker.displayName } : {}) };
    } catch (error) {
      // Settle the failed hiring round so the Supervisor can submit a fresh plan
      // instead of leaving a running work task behind a paused root.
      member.handoffFailure = `Provisioning failed: ${error.message}`;
      const delivery = root.record.deliveries.find(item => item.id === member.deliveryId);
      if (delivery) { delivery.state = 'cancelled'; delivery.failure = error.message; }
      for (const id of [task.id]) {
        const item = id && root.ledger.listTasks().find(candidate => candidate.id === id);
        if (item && !['completed', 'cancelled', 'archived'].includes(item.status)) await root.ledger.cancelTask(item.id, { reason: `Provisioning failed: ${error.message}`, actorId: root.id }).catch(() => {});
      }
      root.record.provisionFailures ??= [];
      root.record.provisionFailures.push({ at: Date.now(), instanceId: call.instanceId, callId: call.id, position: context.position, message: error.message });
      runtime.send(root, root.coordinator.row, member.id, { purpose: 'provision-failed', callId: call.id, position: context.position, error: error.message });
      runtime.resumeSupervisor(root, call.id, { provisionFailed: { position: context.position, error: error.message } });
      await runtime.save(root);
      throw error;
    }
  }
  throw new Error('Unknown approved provisioning operation');
}
export async function dispatchWork(runtime, root, call, work, worker) {
  // Packaged tool names must already have been disclosed to review. Until that
  // review projection is built, do not silently widen the signed tool list.
  const declared = work.definition.context.executionTools;
  const extras = worker.packageTools?.map(tool => tool.name) ?? [];
  const position = root.registry.instance(call.instanceId).module.positions[worker.position] ?? worker.capability;
  if (!position) throw new Error(`Unknown module position ${worker.position}`);
  if (isReadOnlyPosition(position, call.readOnly)) {
    if (extras.some(name => declared.includes(name))) throw new Error('Read-only work cannot execute package tools');
    const registry = root.toolRegistry ?? defaultToolRegistry;
    if (declared.some(name => !registry.isReadOnly(name))) throw new Error('Read-only work requires read-only Host tools');
  } else if (extras.some(name => !declared.includes(name))) throw new Error('Package tool names must be included in reviewed execution capabilities');
  // Durable recall pointer: even after the seat is retired, Clerk can read this
  // exact session by id without scanning workspace history.
  const assignment = (call.assignments ?? []).find(item => item.taskId === work.id);
  if (!assignment) throw new Error('Work assignment index is missing');
  assignment.witnessSessionId = worker.id; assignment.workerId = worker.id;
  const context = work.definition.context ?? {};
  // The work order is delivered in full: the reviewed steps and every attached
  // data field, not just the objective. A planner that writes data into the
  // plan can therefore rely on the executor receiving it.
  const data = context.data && typeof context.data === 'object' && Object.keys(context.data).length ? clone(context.data) : undefined;
  const submission = submissionSpec(position.outputs);
  await runtime.signedDelivery(root, work, worker, { purpose: 'execute', callId: call.id, instanceId: call.instanceId, position: assignment.position }, {
    objective: work.definition.objective,
    ...(Array.isArray(context.steps) ? { steps: clone(context.steps) } : {}),
    ...(data ? { data } : {}),
    ...(context.sourceInventory ? { sourceInventory: clone(context.sourceInventory) } : {}),
    inputs: { ...(worker.inputProjection?.inputs ?? {}), projected: worker.inputProjection?.context ?? [], skillInstructions: worker.skillContext ?? [] },
    constraints: work.definition.constraints, acceptance: work.definition.acceptance,
    outputContract: clone(position.outputs),
    ...(submission ? { submission } : {}),
  });
}

/** Human-readable submission contract so an Agent does not have to guess the
 * output shape. The runtime still validates; this only makes the shape visible. */
function submissionSpec(ports = {}) {
  const names = Object.keys(ports);
  if (!names.length) return null;
  return {
    ports: names,
    format: `outputs must use the declared port(s): ${names.join(', ')}; put everything inside ${names.length === 1 ? names[0] : 'each port'}`,
    example: JSON.stringify({ outputs: Object.fromEntries(names.map(name => [name, {}])) }),
  };
}

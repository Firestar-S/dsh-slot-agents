import { randomUUID } from 'node:crypto';
import { ROLE } from '../core/roles.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { createInteraction, projectInteraction } from '../module/interaction.js';
import { clone } from '../store/canonical.js';
import { assignmentView } from './model-projection.js';
import { resolveResultRefs } from './result-reference.js';
import { parallelReadView } from './parallel-read.js';
import { resetTurnTools } from './turn-tools.js';

const token = task => ({ revision: task.revision, hash: task.hash });

function beginTurn(member, delivery) {
  resetTurnTools(member);
  Object.assign(member, {
    assignment: clone(delivery.assignment), deliveryId: delivery.id,
    busy: true, submitted: false,
  });
}

/** Enqueue is record-only. The serial queue owner calls flush after committing. */
export class DeliveryService {
  constructor(ports) { this.ports = ports; }

  enqueue(root, member, assignment, payload, kind = 'call', sender) {
    const from = sender ?? { id: root.id, role: ROLE.Coordinator };
    const envelope = createInteraction({ kind, sender: from, to: { id: member.id, role: member.role }, rootId: root.id,
      ...(assignment.instanceId ? { instanceId: assignment.instanceId } : {}), ...(assignment.callId ? { callId: assignment.callId } : {}), payload });
    root.record.interactions.push(envelope);
    const delivery = { id: `delivery-${randomUUID()}`, sessionId: member.id, callId: assignment.callId ?? null, assignment: clone(assignment),
      envelope, kind, payload: clone(payload), state: 'queued' };
    root.record.deliveries.push(delivery);
    return delivery;
  }
  async signedDelivery(root, task, member, assignment, payload) {
    await root.ledger.bindTarget(task.ownerId, task.id, member.id);
    const bound = root.ledger.getTask(task.id);
    await root.ledger.dispatch(task.ownerId, task.id, token(bound));
    this.enqueue(root, member, { ...assignment, taskId: bound.id, ...token(bound) }, payload, 'call', { id: bound.ownerId, role: root.ledger.getActor(bound.ownerId).role });
  }
  async flushQueuedDeliveries(root) {
    const queued = root.record.deliveries.filter(item => item.state === 'queued');
    for (const delivery of queued) {
      const member = this.ports.member(delivery.sessionId);
      if (!member || member.busy) continue;
      if (delivery.callId) {
        const call = root.registry.callRecord(delivery.callId);
        if (!root.registry.instance(call.instanceId).activeCallIds.includes(call.id)) { delivery.state = 'cancelled'; continue; }
        if (call.status === 'paused' || call.status === 'cancel-requested') continue;
      }
      const a = delivery.assignment;
      const requestId = delivery.payload?.inputs?.request?.requestId;
      if (a.purpose === 'call' && requestId && member.role === ROLE.Supervisor) {
        const request = root.record.requests?.find(item => item.id === requestId);
        if (request?.ownerCallId === delivery.callId && request.to === member.id) {
          if (request.status !== 'open') { delivery.state = 'cancelled'; continue; }
          if (root.record.userPaused || root.record.deliveries.some(other => ['sent', 'unconfirmed'].includes(other.state) &&
            other.payload?.inputs?.request?.requestId === requestId)) continue;
        }
      }
      if (a.purpose === 'review' && a.targetCallId) {
        try {
          if (CALL_TERMINAL.has(root.registry.callRecord(a.targetCallId).status)) {
            delivery.state = 'cancelled';
            delivery.failure = 'Review target already settled';
            continue;
          }
        } catch { /* the target record is gone; let the role report it */ }
      }
      if (a.purpose === 'call' && member.role === ROLE.Agent && a.callId) {
        const call = root.registry.callRecord(a.callId);
        if (call.isolation || member.isolationCallId) {
          if (!call.isolation || member.isolationCallId !== call.id || call.witnessSessionId !== member.id ||
              member.explicitContext !== (call.isolation.contextMode === 'explicit')) throw new Error('Isolation delivery mismatch');
          if (call.isolation.resultRefs) resolveResultRefs(root, call.ownerId, call.isolation.resultRefs);
        }
        if (call.parentCallId) {
          if (member.callId !== call.id) await this.ports.prepareTools(root, member, call.id);
          await this.ports.applyNativeToolScope(root, member, call);
        }
      }
      if (a.taskId && ['call', 'execute', 'provision'].includes(a.purpose)) {
        const task = root.ledger.getTask(a.taskId);
        if (task.status === 'dispatched') await root.ledger.start(member.id, a.taskId, token(task));
        else if (task.status !== 'running' || task.dispatch?.agentId !== member.id) throw new Error('Delivery is not assigned runnable work');
      }
      if (member.role === ROLE.Supervisor && a.callId && root.registry.callRecord(a.callId).parallelRead) {
        const offset = root.record.deliveries.length;
        if (await this.ports.advanceReaders(root, member, delivery)) {
          // A drained FIFO call can start on the last flush of a kick. Give
          // its new reviews the same opportunity as a normal dispatch.
          queued.push(...root.record.deliveries.slice(offset).filter(item => item.state === 'queued'));
          continue;
        }
      }
      // Submission-only applies to the exact delivery; reconcile the Host lockdown
      // before sending so a normal delivery always restores business tools.
      const submissionOnly = a.submissionOnly === true;
      if (submissionOnly !== Boolean(member.submissionOnly)) {
        const applied = await this.ports.setSubmissionOnly(root, member, submissionOnly);
        if (!applied) {
          delivery.state = 'cancelled';
          delivery.failure = submissionOnly ? 'Submission-only retry could not lock Host business tools' : 'Normal delivery could not restore Host business tools';
          root.record.deliveryFailures ??= [];
          root.record.deliveryFailures.push({ at: Date.now(), deliveryId: delivery.id, sessionId: member.id, failure: delivery.failure });
          continue;
        }
      }
      beginTurn(member, delivery);
      delivery.state = 'sent'; delivery.sentAt = Date.now();
      // A response (including a delayed approval) starts fresh silence time.
      // Meter no model/tool work, and never block an authorized handoff on telemetry.
      if (delivery.callId) {
        try { root.monitor?.observe?.(root.registry.callRecord(delivery.callId), { type: 'activity' }); }
        catch { console.warn('[slot-agents] Delivery activity timestamp unavailable'); }
      }
      // Persist sent before Host handoff. A crash here becomes unconfirmed, not replay.
      await this.ports.save(root);
      const position = this.ports.memberSpec(root, member);
      const peerMessages = member.role === ROLE.Reviewer || member.explicitContext ? [] : (root.record.peerMessages ?? []).filter(message => message.toSessionId === member.id && !message.deliveredAt);
      for (const message of peerMessages) message.deliveredAt = Date.now();
      const request = delivery.payload?.inputs?.request;
      const parent = member.role === ROLE.Supervisor && a.callId && root.registry.callRecord(a.callId);
      const reading = parent?.parallelRead && parallelReadView(root.record, parent);
      this.ports.send(root, member.row, delivery.envelope.header.from.id, { ...projectInteraction(delivery.envelope),
        ...(reading ? { parallelRead: reading, material: parent.inputs.material.value, constraints: parent.constraints,
          acceptance: parent.acceptanceCriteria, outputContract: parent.outputContract } : {}),
        ...(!member.explicitContext && member.role !== ROLE.Reviewer && position?.context ? { positionContext: position.context } : {}),
        ...(peerMessages.length ? { peerData: peerMessages.map(({ id, fromInstanceId, text }) => ({ id, fromInstanceId, text, authority: 'data-only' })) } : {}),
        ...(request ? { requestReminder: { requestId: request.requestId ?? request.id ?? null,
          note: 'This request is addressed to you. Answer it with resolve_request; do not use bind_peer or peer_message, and do not escalate unless a human decision is required.' } } : {}),
        ...(delivery.reminder ? { reminder: delivery.reminder } : {}), assignment: assignmentView(a) });
    }
  }
}

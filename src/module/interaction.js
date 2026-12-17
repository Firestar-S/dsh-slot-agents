import { randomUUID } from 'node:crypto';
import { clone } from '../store/canonical.js';
import { ALL_ROLES, ROLE } from '../core/roles.js';
import { validateClauseShape } from './review-policy.js';

// Contracts describe actions; they never grant authority. The bound host actor is
// the only source of sender identity. Models receive projections, not this header.
export const INTERACTION_VERSION = 1;
export const INTERACTION_KINDS = Object.freeze({
  call: [ROLE.Coordinator, ROLE.Supervisor],
  result: [...ALL_ROLES],
  plan: [ROLE.Supervisor],
  review: [ROLE.Reviewer],
  provision: [ROLE.Provisioner],
  query: [ROLE.Coordinator, ROLE.Supervisor, ROLE.Clerk],
  request: [...ALL_ROLES],
  response: [...ALL_ROLES],
  control: [ROLE.Coordinator, ROLE.Supervisor],
});
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value, label) => {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be a nonblank string`);
  return value;
};
const fields = (value, allowed, label) => {
  if (!object(value)) throw new TypeError(`${label} must be an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new TypeError(`${label}: unknown field '${key}'`);
};
const texts = (value, label) => {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new TypeError(`${label} must be strings`);
  return value;
};
const actor = (value, label) => {
  fields(value, ['id', 'role'], label);
  text(value.id, `${label}.id`);
  if (!ALL_ROLES.includes(value.role)) throw new TypeError(`${label}.role is invalid`);
  return value;
};

export function normalizeInteractionPayload(kind, input) {
  const value = clone(input);
  if (!object(value)) throw new TypeError('interaction payload must be an object');
  switch (kind) {
    case 'call':
      fields(value, ['objective', 'inputs', 'constraints', 'acceptance', 'outputContract', 'budget', 'scope', 'subgoal', 'steps', 'data', 'submission'], 'call');
      text(value.objective, 'call.objective');
      if (value.inputs !== undefined && !object(value.inputs)) throw new TypeError('call.inputs must be an object');
      value.inputs ??= {};
      value.constraints = texts(value.constraints ?? [], 'call.constraints');
      value.acceptance = texts(value.acceptance ?? [], 'call.acceptance');
      if (value.outputContract !== undefined && !object(value.outputContract)) throw new TypeError('outputContract must be an object');
      if (value.scope !== undefined && !['partial', 'final'].includes(value.scope)) throw new TypeError('call.scope must be partial or final');
      if (value.subgoal !== undefined && typeof value.subgoal !== 'string') throw new TypeError('call.subgoal must be text');
      // A work order carries exactly what the planner wrote for the executor:
      // the reviewed steps plus any data the plan attaches. Both are delivered
      // verbatim; neither is a scheduling instruction. A step is free text or a
      // structured object; the plan already accepted both shapes, so delivery
      // must not be stricter than the plan.
      if (value.steps !== undefined && (!Array.isArray(value.steps) ||
        value.steps.some(step => typeof step === 'string' ? !step.trim() : !object(step)))) {
        throw new TypeError('call.steps must be an array of nonempty strings or objects');
      }
      if (value.data !== undefined && !object(value.data)) throw new TypeError('call.data must be an object');
      if (value.submission !== undefined && !object(value.submission)) throw new TypeError('call.submission must be an object');
      break;
    case 'result':
      fields(value, ['status', 'outputs', 'evidence', 'artifacts', 'error', 'summary', 'divergence', 'provenance'], 'result');
      // Retry disclosure is structured so it can be cross-checked against the
      // runtime's own retry record. Scheduling facts stay out of `outputs`, which is
      // business payload destined for the caller.
      if (value.provenance !== undefined) {
        fields(value.provenance, ['retried', 'note'], 'result.provenance');
        if (value.provenance.retried !== undefined && !Number.isSafeInteger(value.provenance.retried)) throw new TypeError('result.provenance.retried must be an integer');
        if (value.provenance.note !== undefined) text(value.provenance.note, 'result.provenance.note');
      }
      if (!['succeeded', 'blocked', 'failed', 'cancelled', 'indeterminate'].includes(value.status)) throw new TypeError('invalid result execution status');
      if (!object(value.outputs ?? {})) throw new TypeError('result.outputs must be an object');
      value.outputs ??= {};
      value.evidence ??= [];
      value.artifacts ??= [];
      if (!Array.isArray(value.evidence) || !Array.isArray(value.artifacts)) throw new TypeError('evidence and artifacts must be arrays');
      if (value.divergence !== undefined) {
        fields(value.divergence, ['observed', 'expected', 'impact', 'proposedAdjustment', 'evidenceRefs'], 'result.divergence');
        for (const key of ['observed', 'expected', 'impact']) {
          if (typeof value.divergence[key] !== 'string' || !value.divergence[key].trim()) throw new TypeError(`result.divergence.${key} must be text`);
        }
        if (!Array.isArray(value.divergence.evidenceRefs) || !value.divergence.evidenceRefs.length) throw new TypeError('result.divergence.evidenceRefs must be nonempty');
      }
      if (value.status === 'blocked' && value.divergence === undefined) throw new TypeError('a blocked result requires divergence evidence');
      if (value.error !== undefined) {
        fields(value.error, ['code', 'message', 'details', 'retryable'], 'error');
        text(value.error.code, 'error.code'); text(value.error.message, 'error.message');
        if (value.error.retryable !== undefined && typeof value.error.retryable !== 'boolean') throw new TypeError('retryable must be boolean');
      }
      break;
    case 'plan':
      fields(value, ['steps', 'objective', 'constraints', 'acceptance', 'summary', 'target', 'inputs', 'budget'], 'plan');
      if (!Array.isArray(value.steps) || !value.steps.length || value.steps.some(step => !object(step))) throw new TypeError('plan.steps must be nonempty objects');
      break;
    case 'review':
      fields(value, ['verdict', 'feedback', 'blockingIssues', 'suggestions', 'resolvedIssueIds', 'subject', 'verificationFocus'], 'review');
      if (!['approve', 'reject'].includes(value.verdict)) throw new TypeError('invalid review verdict');
      if (value.verdict === 'approve' && value.blockingIssues?.length) throw new TypeError('approval cannot contain blockers');
      if (value.verdict === 'reject' && !value.feedback?.trim() && !value.blockingIssues?.length) throw new TypeError('rejection requires a reason');
      validateClauseShape(value.blockingIssues);
      if (value.verificationFocus !== undefined) texts(value.verificationFocus, 'review.verificationFocus');
      if (value.subject !== undefined) {
        fields(value.subject, ['taskId', 'revision', 'hash'], 'review.subject');
        text(value.subject.taskId, 'review.subject.taskId');
        if (!Number.isSafeInteger(value.subject.revision) || value.subject.revision < 1 || !/^[a-f0-9]{64}$/.test(value.subject.hash)) throw new TypeError('review requires exact task revision/hash');
      }
      break;
    case 'provision':
      fields(value, ['positions', 'created', 'summary'], 'provision');
      if (!['positions', 'created'].some(key => Array.isArray(value[key]))) throw new TypeError('provision requires a structured provisioning result');
      break;
    case 'query':
      fields(value, ['scope', 'query', 'ids', 'versionRefs', 'mode', 'tags', 'from', 'to', 'callId'], 'query');
      text(value.scope, 'query.scope');
      if (value.query !== undefined && typeof value.query !== 'string') throw new TypeError('query must be text');
      if (value.callId !== undefined && (typeof value.callId !== 'string' || !value.callId.trim())) throw new TypeError('query.callId must be a nonempty session or call id');
      break;
    case 'request':
      fields(value, ['requestId', 'type', 'reason', 'options', 'evidence', 'details'], 'request');
      text(value.requestId, 'requestId'); text(value.type, 'request.type'); text(value.reason, 'request.reason');
      break;
    case 'response':
      fields(value, ['requestId', 'decision', 'inputs', 'note'], 'response');
      text(value.requestId, 'requestId'); text(value.decision, 'response.decision');
      break;
    case 'control':
      fields(value, ['action', 'reason', 'targetCallId', 'targetInstanceId'], 'control');
      if (!['pause', 'resume', 'cancel', 'accept', 'reject', 'dispose'].includes(value.action)) throw new TypeError('invalid control action');
      if (!value.targetCallId && !value.targetInstanceId) throw new TypeError('control requires a target');
      break;
    default: throw new TypeError(`unknown interaction kind '${kind}'`);
  }
  return value;
}

export function createInteraction({ kind, sender, to, rootId, instanceId, callId, interactionId, parentInteractionId, causationId, deadline, payload }, { now = Date.now, id = randomUUID } = {}) {
  const from = actor(clone(sender), 'sender');
  actor(clone(to), 'to');
  if (!Object.hasOwn(INTERACTION_KINDS, kind) || !INTERACTION_KINDS[kind].includes(from.role)) throw new Error(`role ${from.role} cannot emit ${kind}`);
  const header = {
    version: INTERACTION_VERSION, messageId: `message-${id()}`,
    interactionId: interactionId ?? `interaction-${id()}`, kind,
    rootId: text(rootId, 'rootId'), from, to: clone(to), createdAt: now(),
  };
  for (const [key, value] of Object.entries({ instanceId, callId, parentInteractionId, causationId, deadline })) {
    if (value !== undefined) header[key] = text(value, key);
  }
  return { header, payload: normalizeInteractionPayload(kind, payload) };
}

/** Identity/kind checks are structural; caller still checks ledger/owner/state. */
export function validateInteraction(envelope, { sender, receiver, rootId, authorize, now = Date.now } = {}) {
  const value = clone(envelope);
  fields(value, ['header', 'payload'], 'envelope');
  const h = value.header;
  fields(h, ['version', 'messageId', 'interactionId', 'kind', 'rootId', 'from', 'to', 'createdAt', 'instanceId', 'callId', 'parentInteractionId', 'causationId', 'deadline'], 'header');
  if (h.version !== INTERACTION_VERSION) throw new Error('unsupported interaction version');
  for (const key of ['messageId', 'interactionId', 'rootId']) text(h[key], key);
  actor(h.from, 'from'); actor(h.to, 'to');
  if (!Object.hasOwn(INTERACTION_KINDS, h.kind) || !INTERACTION_KINDS[h.kind].includes(h.from.role)) throw new Error('sender role cannot emit kind');
  if (!Number.isFinite(h.createdAt)) throw new Error('invalid interaction timestamp');
  if (sender && (h.from.id !== sender.id || h.from.role !== sender.role)) throw new Error('sender identity mismatch');
  if (receiver && (h.to.id !== receiver.id || h.to.role !== receiver.role)) throw new Error('receiver identity mismatch');
  if (rootId !== undefined && h.rootId !== rootId) throw new Error('interaction root mismatch');
  if (h.deadline !== undefined && (!Number.isFinite(Date.parse(h.deadline)) || Date.parse(h.deadline) <= now())) throw new Error('interaction deadline expired or invalid');
  value.payload = normalizeInteractionPayload(h.kind, value.payload);
  // Absence of an authorization decision is never permission to execute.
  if (typeof authorize !== 'function' || authorize(value) !== true) throw new Error('interaction authorization required');
  return value;
}

export function projectInteraction(envelope) {
  const payload = normalizeInteractionPayload(envelope.header.kind, envelope.payload);
  return { purpose: envelope.header.kind, ...payload };
}

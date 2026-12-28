import { isDeepStrictEqual as equal } from 'node:util';
import { projectInteraction } from '../module/interaction.js';
import { assignmentView } from './model-projection.js';

const deny = reason => ({ ok: false, reason });
const mismatch = () => deny('无法将最后一轮与本次分派唯一对应。');
const uncertain = () => deny('不能确认模型在首次工具执行前失败，请核实已有成果。');
const metadata = new Set(['session/end-seed', 'permission/preset', 'approval/policy', 'sandbox/mode', 'model/selection']);

// Legacy work messages have no deliveryId. Require exactly one post-send
// inbox insertion, the same consumed message, and the complete projected wire.
function matches(member, root, delivery, message) {
  const { envelope, assignment } = delivery;
  const { header } = envelope;
  const sender = header.from.id;
  if (!sender || sender !== member.ownerId || header.to.id !== member.id || header.rootId !== root.id || !equal(delivery.payload, envelope.payload) ||
      header.kind !== 'call' || delivery.kind !== 'call' || !delivery.callId || header.callId !== delivery.callId ||
      assignment.callId !== delivery.callId || assignment.purpose !== 'execute' || assignment.submissionOnly ||
      assignment.position !== member.position || header.instanceId !== member.instanceId || assignment.instanceId !== member.instanceId ||
      message.role !== 'user' || message.source?.kind !== 'agent-message' || message.source.form !== 'relay' ||
      message.source.senderSessionId !== sender || message.content.length !== 1 || message.content[0].type !== 'text') return false;
  const prefix = `Agent ${sender} sent a message:\n`;
  const text = message.content[0].text;
  if (!text.startsWith(prefix)) return false;
  const group = root.record.moduleInstances.find(item => item.id === member.instanceId);
  const position = group.module.positions[member.position] ?? member.capability;
  if (!position) return false;
  const expected = { ...projectInteraction(envelope), assignment: assignmentView(assignment) };
  if (!member.explicitContext && position.context) expected.positionContext = position.context;
  if (delivery.reminder) expected.reminder = delivery.reminder;
  return equal(JSON.parse(text.slice(prefix.length)), expected);
}

function check(root, member, delivery, events) {
  if (!Array.isArray(events) || !events.length || !Number.isSafeInteger(delivery.sentAt) || delivery.sentAt <= 0) return mismatch();
  let i = events.findIndex(event => event.time >= delivery.sentAt);
  if (i < 0) return mismatch();
  for (let n = i; n < events.length; n++) {
    const e = events[n];
    if (e.seq !== n || !Number.isSafeInteger(e.time) || e.time < delivery.sentAt) return mismatch();
  }
  const inbox = events[i++];
  if (inbox.type !== 'agent/inbox/spliced' || inbox.data.target !== 'next-turn' || inbox.data.start !== 0 ||
      inbox.data.removedCount || inbox.data.inserted.length !== 1) return mismatch();
  const start = events[i++], turn = start.data.turn;
  if (start.type !== 'turn/start' || !Number.isSafeInteger(turn) || turn < 1) return mismatch();
  const take = type => {
    const event = events[i++];
    if (event?.type !== type || event.data.turn !== turn || event.data.step !== 1) return null;
    return event.data;
  };
  const pop = events[i++];
  if (pop.type !== 'agent/inbox/spliced' || pop.data.target !== 'next-turn' || pop.data.start !== 0 ||
      pop.data.removedCount !== 1 || pop.data.inserted.length || !take('step/start')) return mismatch();
  // The first turn can contain the initial system prompt before the relay.
  if (events[i]?.type === 'system/message' && !take('system/message')) return mismatch();
  const message = events[i++];
  if (message.type !== 'user/message' || message.surfaceOp !== 'append' || !message.data.id ||
      !equal(message.data, inbox.data.inserted[0]) || !matches(member, root, delivery, message.data)) return mismatch();
  while (['request/header', 'request/context'].includes(events[i]?.type)) i++;
  let attempts = 0, failure;
  // Only a single finish/error chunk is admitted per model request. Unknown
  // events, mixed streams, partial tool calls and later turns all fail closed.
  while (true) {
    const stream = take('assistant/attempt')?.stream;
    const chunk = stream?.[0]?.chunk;
    if (!Array.isArray(stream) || stream.length !== 1 || stream[0].type !== 'chunk' || chunk?.type !== 'finish' ||
        chunk.reason?.kind !== 'error' || !chunk.reason.failure?.code) return uncertain();
    attempts++;
    failure = chunk.reason.failure;
    if (events[i]?.type !== 'llm/retry') break;
    const retry = take('llm/retry'), restart = take('llm/retry-started');
    if (!retry?.retryId || retry.retryId !== restart?.retryId || retry.retry !== restart.retry) return uncertain();
  }
  if (!take('step/end')) return uncertain();
  const end = events[i++];
  if (end?.type !== 'turn/end' || end.data.turn !== turn || end.data.reason?.kind !== 'error' ||
      !equal(end.data.reason.error, failure)) return uncertain();
  if (events.slice(i).some(event => !metadata.has(event.type))) return deny('原执行结束后出现新活动，请重新核对岗位。');
  return { ok: true, turn, endSeq: end.seq, attempts, reason: '首步模型请求失败，未发现工具执行或后续分派。' };
}

/** Evidence only; callers still validate ledger ownership and serialize confirmation. */
export async function retryEvidence(runtime, member, delivery) {
  try {
    const agent = member.row.agent, root = runtime.root(member.rootId);
    const current = () => agent.id === member.id && member.id === delivery.sessionId && member.role === 'Agent' &&
      agent.status === 'idle' && member.row.agent === agent && !member.row.disposed &&
      ['unconfirmed', 'sent'].includes(delivery.state) && !!delivery.id &&
      root.record.deliveries.findLast(d => d.sessionId === member.id) === delivery;
    if (!current()) return mismatch();
    const session = agent.session;
    if (typeof session?.snapshotEvents === 'function') {
      if (session.id !== member.id) return mismatch();
      const events = session.snapshotEvents();
      if (events.length !== session.seq) return mismatch();
      return check(root, member, delivery, events);
    }
    const query = runtime.ctx?.sessionQuery ?? runtime.ctx?.get?.('sessionQuery');
    const snapshot = await query.readSession(member.id);
    if (!current() || snapshot.session.id !== member.id) return mismatch();
    return check(root, member, delivery, snapshot.events);
  } catch { return deny('无法验证完整岗位记录，未允许重试。'); }
}

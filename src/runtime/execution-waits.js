// Process-local evidence only. A pending tool is not proof of success, nor is
// a transient assistant frame a business event. Keep IDs/times, never content.
const MAX_WAIT_MS = 30 * 60_000;
const positive = n => Number.isSafeInteger(n) && n > 0;
const identifier = id => typeof id === 'string' && id.length > 0 && id.length <= 512;
const current = (row, member) => row && member.busy && row.member === member &&
  row.assignment === member.assignment && row.callId === member.assignment?.callId;

export class ExecutionWaits {
  #seats = new Map();

  // Tool start and result are committed by the Host, even for native tools
  // outside our management wrappers. Only a paired result refreshes activity.
  observe(member, { type, data, time }, now = Date.now()) {
    const { id, assignment } = member;
    const row = this.#seats.get(id);
    if (type === 'turn/end' || type === 'turn/start' || type === 'step/end' || !member.busy || !assignment?.callId) {
      this.#seats.delete(id);
      return;
    }
    if (!positive(data?.turn) || !positive(data.step)) return;
    const { turn, step } = data;
    const sameStep = current(row, member) && row.turn === turn && row.step === step;
    if (type === 'step/start') {
      if (!sameStep) this.#seats.set(id, { member, assignment, callId: assignment.callId, turn, step,
        startedAt: now, pending: new Set() });
      return;
    }
    if (!sameStep) return;
    if (type === 'assistant/message' || type === 'assistant/attempt' || type === 'llm/retry') row.stream = null;
    if (type === 'tool/call' && identifier(data.callId) && identifier(data.name) &&
        Number.isSafeInteger(time) && time >= 0 && time <= now) {
      row.stream = null;
      // A whole batch shares one non-renewable deadline, including parallel calls.
      row.toolsAt ??= time;
      row.pending.add(data.callId);
    } else if (type === 'tool/result') {
      return row.pending.delete(data.message?.toolCallId ?? data.message?.source?.callId);
    }
  }

  stream(member, frame, now = Date.now()) {
    const row = this.#seats.get(member.id);
    if (!current(row, member) || row.toolsAt != null || !identifier(frame?.attemptId)) return;
    if (frame.type === 'start') {
      if (row.turn === frame.turn && row.step === frame.step && !row.stream) {
        row.stream = { id: frame.attemptId, index: -1, lastDelta: null };
      }
      return;
    }
    const stream = row.stream;
    if (stream?.id !== frame.attemptId) return;
    if (frame.type === 'end') { row.stream = null; return; }
    if (frame.type !== 'chunk' || !Number.isSafeInteger(frame.index) || frame.index <= stream.index ||
        !Number.isSafeInteger(frame.time) || frame.time < row.startedAt || frame.time > now) return;
    stream.index = frame.index;
    const chunk = frame.chunk;
    const delta = chunk?.type === 'tool-call-delta' ? chunk.argumentsDelta
      : chunk?.type === 'text-delta' || chunk?.type === 'reasoning-delta' ? chunk.text : null;
    if (typeof delta === 'string' && delta.length) stream.lastDelta = frame.time;
  }

  protected(callId, now, timeout) {
    for (const row of this.#seats.values()) {
      if (row.callId !== callId || !current(row, row.member)) continue;
      if (row.pending.size && now < row.toolsAt + MAX_WAIT_MS) return true;
      // A start alone gets no indefinite credit. Each fresh, ordered non-empty
      // delta buys one silence interval, never beyond this step's fixed cap.
      const last = row.stream?.lastDelta;
      if (last != null && now < Math.min(row.startedAt + MAX_WAIT_MS, last + timeout)) return true;
    }
    return false;
  }

  stop(callId) {
    for (const [id, row] of this.#seats) if (row.callId === callId) this.#seats.delete(id);
  }
}

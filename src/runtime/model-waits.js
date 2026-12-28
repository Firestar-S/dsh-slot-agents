// Live, per-seat leases from committed DSH session/event records only. Never
// persist a claim that an old Host is still retrying, or infer replay safety.
const SERIES_LIMIT_MS = 30 * 60_000;
const positive = value => Number.isSafeInteger(value) && value > 0;

export class ModelWaits {
  #seats = new Map();

  observe(member, event, now = Date.now()) {
    const { id, assignment } = member;
    const { type, data, time } = event;
    const prior = this.#seats.get(id);
    if (['step/start', 'step/end', 'turn/start', 'turn/end', 'assistant/message', 'tool/call', 'tool/result'].includes(type)) {
      this.#seats.delete(id);
      return;
    }
    if (!member.busy || !assignment?.callId || !positive(data?.turn) || !positive(data.step) ||
        !Number.isSafeInteger(time) || time < 0 || time > now) return;
    if (type !== 'llm/retry' && type !== 'llm/retry-started') return;
    const { turn, step, retry, retryId, maxRetries, delayMs } = data;
    if (!positive(retry) || typeof retryId !== 'string' || !retryId || retryId.length > 256) return;
    const sameStep = prior && prior.assignment === assignment && prior.turn === turn && prior.step === step;
    if (sameStep && prior.observedAt > time) return;
    if (type === 'llm/retry-started') {
      if (!sameStep || prior.retryId !== retryId || prior.retry !== retry || prior.phase !== 'model-backoff') return;
      prior.phase = 'model-retrying';
      prior.nextRetryAt = null;
      prior.observedAt = time;
      return;
    }
    if (!positive(maxRetries) || retry > maxRetries || !Number.isFinite(delayMs) || delayMs < 0 ||
        !Number.isSafeInteger(time + Math.ceil(delayMs))) return;
    if (sameStep && prior.retryId === retryId && prior.retry >= retry) return;
    this.#seats.set(id, { member, assignment, callId: assignment.callId, turn, step, retryId, retry, maxRetries,
      phase: 'model-backoff', observedAt: time, nextRetryAt: time + Math.ceil(delayMs),
      // A changed retry policy/ID in the same step cannot renew the hard cap.
      deadline: sameStep ? prior.deadline : time + SERIES_LIMIT_MS });
  }

  inspect(callId, now, stallTimeoutMs) {
    let latest;
    for (const [sessionId, row] of this.#seats) {
      if (row.callId !== callId || !row.member.busy || row.member.assignment !== row.assignment ||
          row.assignment.callId !== callId || row.observedAt > now) continue;
      const { phase, turn, step, retry, maxRetries, observedAt, nextRetryAt } = row;
      // After scheduled wakeup (or actual request start) allow one ordinary
      // silence window. No evidence / expired lease => normal stall policy.
      const expiresAt = Math.min(row.deadline, (nextRetryAt ?? observedAt) + stallTimeoutMs);
      if (now < expiresAt && (!latest || latest.observedAt < observedAt)) {
        latest = { phase, sessionId, turn, step, retry, maxRetries, observedAt, nextRetryAt, expiresAt };
      }
    }
    return latest;
  }

  stop(callId) {
    for (const [id, row] of this.#seats) if (row.callId === callId) this.#seats.delete(id);
  }
}

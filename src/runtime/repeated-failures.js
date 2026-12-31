import { createHash } from 'node:crypto';

// Live evidence only. Never scan the log, store raw arguments/results or infer
// lack of progress from elapsed time, usage, or a series of successful probes.
const WINDOW = 32, MAX_PERIOD = 8, REPEATS = 3;
const bounded = value => typeof value === 'string' && value.length > 0 && value.length <= 2048;
const digest = parts => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const waiting = /(?:^|[._-])(?:poll|wait|watch|status|retry|list|inspect)(?:[._-]|$)|^(?:job_output|terminal_read)$/i;

function repeatedPeriod(history) {
  const n = history.length;
  for (let p = 1; p <= MAX_PERIOD && p * REPEATS <= n; p++) {
    let i = n - 1;
    while (i >= n - p * (REPEATS - 1) && history[i] === history[i - p]) i--;
    if (i < n - p * (REPEATS - 1)) return p;
  }
  return 0;
}

export class RepeatedFailures {
  #seats = new WeakMap();

  observe(member, { type, data }) {
    if (type === 'turn/start' || type === 'turn/end' || type === 'llm/retry' || type === 'user/message') {
      this.#seats.delete(member);
      return;
    }
    if (type !== 'tool/call' && type !== 'tool/result') return;
    const { assignment } = member;
    const { turn, step } = data ?? {};
    if (!member.busy || !assignment?.callId || !Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) {
      this.#seats.delete(member);
      return;
    }
    let row = this.#seats.get(member);
    if (!row || row.assignment !== assignment || row.callId !== assignment.callId || row.turn !== turn) {
      row = { assignment, callId: assignment.callId, turn, history: [] };
      this.#seats.set(member, row);
    }
    // Only single-tool steps count. Simultaneous failures in a batch are not
    // independent retries; missing, oversized or ambiguous evidence breaks a run.
    const reset = () => { row.pending = null; row.history.length = 0; row.warning = null; };
    if (type === 'tool/call') {
      const { name, callId, arguments: args } = data;
      const parallel = row.step === step;
      row.step = step;
      if (parallel || !bounded(callId) || !bounded(args) || !bounded(name) || name.length > 80 || waiting.test(name)) return reset();
      if (row.pending) reset();
      row.pending = { callId, name, key: digest([name, args]) };
      return;
    }
    const { message, error } = data;
    const pending = row.pending;
    const id = message?.toolCallId ?? message?.source?.callId;
    const content = message?.content;
    const text = content?.[0]?.text;
    if (!pending || pending.callId !== id || row.step !== step || message?.isError !== true ||
        !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text' || !bounded(text) ||
        [error?.code, error?.name, error?.reason].some(v => v != null && (typeof v !== 'string' || v.length > 2048))) return reset();
    row.pending = null;
    if (row.history.length === WINDOW) row.history.shift();
    row.history.push(digest([pending.key, error?.code, error?.name, error?.reason, text]));
    const period = repeatedPeriod(row.history);
    row.warning = period ? { tool: pending.name, period, repeats: REPEATS } : null;
  }

  warning(member) {
    const row = this.#seats.get(member);
    if (row?.warning && member.busy && member.assignment === row.assignment && member.assignment.callId === row.callId) {
      return { ...row.warning };
    }
  }
}

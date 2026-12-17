/**
 * Conservative repair for model-generated tool-call JSON.
 *
 * The Host parses tool-call arguments before the tool body runs, so a malformed
 * payload never reaches the runtime. This module does not pretend to execute
 * such a call; it extracts the failed attempt from the durable stream and tells
 * the one-shot retry exactly what structural repair would make it parse.
 *
 * Only missing closing braces/brackets are considered repairable. Unterminated
 * strings, trailing commas, extra roots and mismatched closers are rejected:
 * guessing those would silently change the model's intended value.
 */

const OPEN_TO_CLOSE = { '{': '}', '[': ']' };

/**
 * Try to make `text` parse by appending only its missing closing brackets.
 * @param {string} text - raw tool-call argument text.
 * @returns {{ok: true, repaired: string, appended: string, depth: number, tail: string}
 *   | {ok: false, reason: string, tail?: string}}
 */
export function repairJsonClosers(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, reason: 'empty-arguments' };
  const stack = [];
  let inString = false;
  let escaped = false;
  let rootComplete = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{' || char === '[') {
      if (rootComplete) return { ok: false, reason: 'content-after-root', tail: text.slice(-160) };
      stack.push(char);
      continue;
    }
    if (char === '}' || char === ']') {
      const open = stack.pop();
      if (open === undefined || OPEN_TO_CLOSE[open] !== char) return { ok: false, reason: 'mismatched-closer', tail: text.slice(-160) };
      if (stack.length === 0) rootComplete = true;
      continue;
    }
    if (rootComplete && !/\s/.test(char)) return { ok: false, reason: 'content-after-root', tail: text.slice(-160) };
  }
  if (inString) return { ok: false, reason: 'unterminated-string', tail: text.slice(-160) };
  if (!stack.length) {
    try { JSON.parse(text); return { ok: true, repaired: text, appended: '', depth: 0, tail: text.slice(-160) }; }
    catch { return { ok: false, reason: 'invalid-json', tail: text.slice(-160) }; }
  }
  const appended = stack.reverse().map(open => OPEN_TO_CLOSE[open]).join('');
  const repaired = text + appended;
  try {
    JSON.parse(repaired);
    return { ok: true, repaired, appended, depth: appended.length, tail: text.slice(-160) };
  } catch {
    return { ok: false, reason: 'invalid-after-closing', tail: text.slice(-160) };
  }
}

/** Tool calls reconstructed from one durable `assistant/attempt` stream.
 * Host builds differ: stored attempts may contain a compact `tool-call-chunks`
 * entry, while live adapters emit `tool-call-delta` chunks. Support both. */
export function toolCallsFromAttempt(events = []) {
  const attempt = [...events].reverse().find(event => event?.type === 'assistant/attempt');
  const stream = attempt?.data?.stream;
  if (!Array.isArray(stream)) return [];
  const calls = new Map();
  const ensure = index => {
    if (!calls.has(index)) calls.set(index, { index, id: '', name: '', text: '' });
    return calls.get(index);
  };
  for (const item of stream) {
    const chunk = item?.chunk ?? item;
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'block-start' && chunk.blockType === 'tool-call') {
      ensure(chunk.index);
      continue;
    }
    if (chunk.type === 'tool-call-delta') {
      const call = ensure(chunk.index);
      if (typeof chunk.id === 'string' && chunk.id) call.id = chunk.id;
      if (typeof chunk.name === 'string' && chunk.name) call.name = chunk.name;
      if (typeof chunk.argumentsDelta === 'string') call.text += chunk.argumentsDelta;
      continue;
    }
    if (chunk.type === 'tool-call-chunks') {
      const call = ensure(chunk.index);
      if (typeof chunk.id === 'string' && chunk.id) call.id = chunk.id;
      if (typeof chunk.name === 'string' && chunk.name) call.name = chunk.name;
      if (Array.isArray(chunk.args)) call.text += chunk.args.join('');
      continue;
    }
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
      const call = ensure(chunk.index);
      if (typeof chunk.block.id === 'string' && chunk.block.id) call.id = chunk.block.id;
      if (typeof chunk.block.name === 'string' && chunk.block.name) call.name = chunk.block.name;
      if (typeof chunk.block.arguments === 'string') call.text = chunk.block.arguments;
    }
  }
  return [...calls.values()].filter(call => call.name || call.text);
}

/** The last tool call in the most recent failed attempt, if the Host retained it. */
export function failedToolCallFromMember(member) {
  let events;
  try { events = member?.row?.agent?.session?.snapshotEvents?.() ?? []; } catch { return null; }
  return toolCallsFromAttempt(events).at(-1) ?? null;
}

/**
 * Build a compact diagnosis for the submission-only retry. The full repaired
 * payload is deliberately not included: retries must stay small, and the tail
 * plus the exact missing closers is enough for the model to finish its copy.
 * @param {object|null} attempt - recovered tool call.
 * @param {unknown} error - Host turn error.
 */
export function diagnoseToolCall(attempt, error) {
  const parserError = String(error?.message ?? error ?? '').split('\n')[0].trim().slice(0, 400);
  if (!attempt?.text) return { parserError: parserError || null, tool: attempt?.name ?? null };
  const repair = repairJsonClosers(attempt.text);
  const bytes = Buffer.byteLength(attempt.text, 'utf8');
  return {
    parserError: parserError || null,
    tool: attempt.name || null,
    bytes,
    ...(repair.ok
      ? { ok: true, depth: repair.depth, appended: repair.appended, tail: repair.tail }
      : { ok: false, reason: repair.reason, ...(repair.tail ? { tail: repair.tail } : {}) }),
  };
}

/** Only structural fields are persisted; never the whole failed payload. */
export function compactDiagnosis(diagnosis) {
  if (!diagnosis) return null;
  return {
    ...(diagnosis.tool ? { tool: diagnosis.tool } : {}),
    ...(diagnosis.bytes !== undefined ? { bytes: diagnosis.bytes } : {}),
    ...(diagnosis.parserError ? { parserError: diagnosis.parserError } : {}),
    ...(diagnosis.ok === true
      ? { ok: true, depth: diagnosis.depth, appended: diagnosis.appended, tail: diagnosis.tail }
      : { ok: false, ...(diagnosis.reason ? { reason: diagnosis.reason } : {}), ...(diagnosis.tail ? { tail: diagnosis.tail } : {}) }),
  };
}

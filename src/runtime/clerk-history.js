import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { clone, sha256 } from '../store/canonical.js';

const DAY = 86400000;
const TYPES = ['user/message', 'assistant/message', 'tool/result'];
const assert = (value, message) => { if (!value) throw new TypeError(message); };
const textParts = content => (content ?? []).flatMap(block => block.type === 'text' ? [block.text] : block.type === 'tool-call' ? [block.name, block.arguments] : []).map(value => String(value).trim()).filter(Boolean);
const eventText = event => {
  if (event.type === 'user/message') return textParts(event.data?.content).join('\n');
  if (event.type === 'assistant/message') return textParts(event.data?.message?.content).join('\n');
  if (event.type === 'tool/result') return [...textParts(event.data?.message?.content), event.data?.error?.name ?? '', event.data?.error?.code ?? ''].map(value => value.trim()).filter(Boolean).join('\n');
  return '';
};
const refKey = ref => JSON.stringify([ref.sessionId, ref.seq, ref.time, ref.hash]);
function page(offset, limit, maximum) {
  assert(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit > 0 && limit <= maximum, 'Invalid history pagination');
}
export function historyWindow({ from, to, now = Date.now() } = {}) {
  assert(Number.isSafeInteger(now) && now >= 0, 'History now must be Unix epoch milliseconds');
  to ??= now;
  from ??= Math.max(0, to - DAY);
  assert(Number.isSafeInteger(from) && from >= 0 && Number.isSafeInteger(to) && to >= 0 && from <= to && to <= now, 'History range requires safe epoch milliseconds with 0 <= from <= to <= now');
  return { from, to };
}

/** Read-only root history. Raw/shadowed events remain searchable after surface
 * archival, but only for sessions that belong to this exact root: the root
 * session, its live role seats and every session the durable record still
 * references (deliveries, witnesses, interactions, requests). Only Clerk
 * receives paged text; callers receive citations. */
export class ClerkHistory {
  constructor(ctx, { workspace, rootId, sessionIds, since, now = Date.now, maxSessions = 200, maxMatches = 500 } = {}) {
    assert(typeof workspace === 'string' && workspace, 'History workspace required');
    const query = ctx.sessionQuery ?? ctx.get?.('sessionQuery');
    assert(query && ['filterEvents', 'readEvent'].every(name => typeof query[name] === 'function'), 'History requires native sessionQuery filters and exact reads');
    // A Set or a live provider: workstation history must never fall back to a
    // workspace-wide scan.
    assert(sessionIds instanceof Set || typeof sessionIds === 'function', 'Root session scope required');
    assert(since === undefined || (Number.isSafeInteger(since) && since >= 0), 'History since must be epoch milliseconds');
    assert(Number.isSafeInteger(maxSessions) && maxSessions > 0 && Number.isSafeInteger(maxMatches) && maxMatches > 0, 'History bounds must be positive integers');
    this.query = query; this.workspace = resolve(workspace); this.rootId = rootId; this.now = now;
    this.sessionIds = sessionIds; this.since = since;
    this.maxSessions = maxSessions; this.maxMatches = maxMatches; this.receipts = new Map();
  }
  /** The exact session set is re-read per query so new seats are visible and a
   * foreign session can never be reached through a receipt. */
  inScope(sessionId) {
    const allowed = typeof this.sessionIds === 'function' ? this.sessionIds() : this.sessionIds;
    return allowed instanceof Set && allowed.has(sessionId);
  }
  async search({ query = '', from, to, offset = 0, limit = 10, receiptId, signal } = {}) {
    page(offset, limit, 50);
    if (receiptId) {
      const receipt = this._receipt(receiptId);
      return this._page(receipt, offset, limit);
    }
    assert(offset === 0, 'History continuation requires receiptId to preserve the frozen window');
    assert(typeof query === 'string' && query.length <= 12000, 'History query must be bounded text');
    const window = historyWindow({ from: from ?? this.since, to, now: this.now() });
    // Workspace membership in DSH 0.4 is independent of a Session's current
    // directory. The durable root record already names the exact role/root
    // Sessions that belong to this task; never re-scope them by cwd.
    const allowed = typeof this.sessionIds === 'function' ? this.sessionIds() : this.sessionIds;
    assert(allowed instanceof Set, 'History session scope is unavailable');
    const candidates = [...allowed].map(sessionId => ({ header: { id: sessionId } }));
    const receipt = { id: randomUUID(), query, window, cards: [], seen: new Set(), reads: new Map(), totals: new Map(), errors: [], coverage: { scope: 'root-history', rootId: this.rootId, workspace: this.workspace, ...window, scannedSessions: 0, totalSessions: candidates.length, complete: candidates.length <= this.maxSessions, truncated: candidates.length > this.maxSessions } };
    for (const record of candidates.slice(0, this.maxSessions)) {
      if (signal?.aborted) throw signal.reason ?? new Error('History search aborted');
      try {
        // Event time, not session creation time: an old session can contain a
        // new task. Omitting a surface filter deliberately includes shadowed log.
        const filters = [{ kind: 'time', ...window }, { kind: 'type', values: TYPES }, ...(query.trim() ? [{ kind: 'text', text: query }] : [])];
        const documents = await this.query.filterEvents(record.header.id, filters);
        for (const document of documents) {
          if (!TYPES.includes(document.type) || !Number.isSafeInteger(document.time) || document.time < window.from || document.time > window.to || typeof document.text !== 'string') continue;
          if (receipt.cards.length >= this.maxMatches) { receipt.coverage.complete = false; receipt.coverage.truncated = true; break; }
          const ref = { kind: 'history', sessionId: record.header.id, seq: document.seq, time: document.time, hash: sha256(document.text) };
          receipt.cards.push({ ...ref, type: document.type, surface: document.surface, snippet: document.text.slice(0, 600) });
        }
      } catch (error) {
        receipt.errors.push({ sessionId: record.header.id, message: String(error.message ?? error).slice(0, 500) });
        receipt.coverage.complete = false;
      }
      receipt.coverage.scannedSessions++;
      if (receipt.cards.length >= this.maxMatches) { receipt.coverage.complete = false; receipt.coverage.truncated = true; break; }
    }
    receipt.cards.sort((a, b) => b.time - a.time || a.sessionId.localeCompare(b.sessionId) || b.seq - a.seq);
    receipt.coverage.matches = receipt.cards.length;
    this.receipts.set(receipt.id, receipt);
    return this._page(receipt, offset, limit);
  }
  _receipt(id) {
    const receipt = this.receipts.get(id);
    assert(receipt, 'Unknown history receipt');
    return receipt;
  }
  /**
   * Read one known worker session by its durable witness id. No workspace scan
   * and no default one-day window: the caller already holds the exact pointer,
   * so the only bounds are the session itself and the requested page.
   */
  async searchSession({ sessionId, query = '', from, to, offset = 0, limit = 10, signal } = {}) {
    page(offset, limit, 50);
    assert(typeof sessionId === 'string' && sessionId, 'Witness session id is required');
    assert(this.inScope(sessionId), 'History session is outside the current root');
    assert(typeof query === 'string' && query.length <= 12000, 'History query must be bounded text');
    const window = historyWindow({ from: from ?? 0, to, now: this.now() });
    const receipt = { id: randomUUID(), query, window, cards: [], seen: new Set(), reads: new Map(), totals: new Map(), errors: [],
      coverage: { scope: 'witness-session', sessionId, ...window, scannedSessions: 1, totalSessions: 1, complete: true, truncated: false } };
    try {
      const filters = [{ kind: 'time', ...window }, { kind: 'type', values: TYPES }, ...(query.trim() ? [{ kind: 'text', text: query }] : [])];
      const documents = await this.query.filterEvents(sessionId, filters);
      for (const document of documents) {
        if (!TYPES.includes(document.type) || !Number.isSafeInteger(document.time) || document.time < window.from || document.time > window.to || typeof document.text !== 'string') continue;
        const ref = { kind: 'history', sessionId, seq: document.seq, time: document.time, hash: sha256(document.text) };
        receipt.cards.push({ ...ref, type: document.type, surface: document.surface, snippet: document.text.slice(0, 600) });
      }
    } catch (error) {
      receipt.errors.push({ sessionId, message: String(error.message ?? error).slice(0, 500) });
      receipt.coverage.complete = false;
    }
    receipt.cards.sort((a, b) => a.seq - b.seq);
    receipt.coverage.matches = receipt.cards.length;
    this.receipts.set(receipt.id, receipt);
    return this._page(receipt, offset, limit);
  }
  /**
   * Read one exact history reference the query already addressed (`sessionId#seq`).
   * No search receipt is required: the caller named the reference, so build a
   * receipt that contains it, page to it, and read. Unknown references fail with
   * the same bounded receipt check as a discovered read.
   */
  async readExact({ sessionId, seq, offset = 0, limit = 4000, signal } = {}) {
    page(offset, limit, 8000);
    assert(this.inScope(sessionId), 'History session is outside the current root');
    const first = await this.searchSession({ sessionId, query: '', offset: 0, limit: 50, signal });
    const receiptId = first.receiptId;
    let found = first.cards.some(card => card.seq === seq);
    let cursor = first.nextOffset;
    while (!found && cursor !== null) {
      const next = await this.search({ receiptId, offset: cursor, limit: 50, signal });
      found = next.cards.some(card => card.seq === seq);
      cursor = next.nextOffset;
    }
    assert(found, `History reference ${sessionId}#${seq} was not found in this session`);
    return this.read({ receiptId, sessionId, seq, offset, limit, signal });
  }
  _page(receipt, offset, limit) {    const cards = receipt.cards.slice(offset, offset + limit);
    for (const card of cards) receipt.seen.add(refKey(card));
    return clone({ receiptId: receipt.id, kind: 'history', window: receipt.window, cards, errors: receipt.errors,
      coverage: { ...receipt.coverage, returned: cards.length, pageComplete: offset + cards.length >= receipt.cards.length },
      nextOffset: offset + cards.length < receipt.cards.length ? offset + cards.length : null });
  }
  async read({ receiptId, sessionId, seq, offset = 0, limit = 4000, signal } = {}) {
    page(offset, limit, 8000);
    const receipt = this._receipt(receiptId);
    const card = receipt.cards.find(value => value.sessionId === sessionId && value.seq === seq && receipt.seen.has(refKey(value)));
    assert(card, 'History reference was not seen in this query');
    const observed = await this.query.readEvent({ sessionId, seq, before: 0, after: 0 }, signal);
    assert(this.inScope(sessionId), 'History session is outside the current root');
    assert(observed.session?.id === sessionId, 'History session identity mismatch');
    const event = observed.target;
    assert(event?.seq === seq && event.time === card.time && event.time >= receipt.window.from && event.time <= receipt.window.to && TYPES.includes(event.type), 'History event changed or is outside requested range');
    const text = eventText(event);
    assert(sha256(text) === card.hash, 'History event content mismatch');
    const chars = Array.from(text), content = chars.slice(offset, offset + limit).join('');
    const key = refKey(card), ranges = [...(receipt.reads.get(key) ?? []), [Math.min(offset, chars.length), Math.min(offset + limit, chars.length)]].sort((a, b) => a[0] - b[0]);
    receipt.reads.set(key, ranges); receipt.totals.set(key, chars.length);
    let end = 0;
    for (const [start, stop] of ranges) { if (start > end) break; end = Math.max(end, stop); }
    return clone({ receiptId, kind: 'history', reference: { kind: 'history', sessionId, seq, time: card.time, hash: card.hash }, content, offset, total: chars.length, nextOffset: offset + limit < chars.length ? offset + limit : null, complete: end >= chars.length, untrusted: true });
  }
  receipt(id) {
    const receipt = this._receipt(id);
    return clone({ receiptId: id, kind: 'history', window: receipt.window, cards: receipt.cards, errors: receipt.errors, coverage: receipt.coverage,
      sources: receipt.cards.filter(card => receipt.seen.has(refKey(card))).map(card => {
        let end = 0;
        for (const [start, stop] of receipt.reads.get(refKey(card)) ?? []) { if (start > end) break; end = Math.max(end, stop); }
        return { ref: { kind: 'history', sessionId: card.sessionId, seq: card.seq, time: card.time, hash: card.hash }, readComplete: receipt.totals.has(refKey(card)) && end >= receipt.totals.get(refKey(card)), readThrough: end };
      }) });
  }
  validateSources(receiptIds, sources) {
    if (!Array.isArray(sources) || !sources.length) return false;
    return sources.every(source => source?.kind === 'history' && receiptIds.some(id => {
      const receipt = this.receipts.get(id);
      if (!receipt) return false;
      const card = receipt.cards.find(value => refKey(value) === refKey(source));
      if (!card || !receipt.seen.has(refKey(card)) || !receipt.totals.has(refKey(card))) return false;
      let end = 0;
      for (const [start, stop] of receipt.reads.get(refKey(card)) ?? []) { if (start > end) break; end = Math.max(end, stop); }
      return end >= receipt.totals.get(refKey(card));
    }));
  }
}

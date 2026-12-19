import { randomUUID } from 'node:crypto';
import { canonical, clone } from '../store/canonical.js';
import { moduleCard } from './assets.js';
import { normalizeExactRef } from './ports.js';

const KINDS = new Set(['modules', 'skills', 'documents', 'tools']);
const assert = (condition, message) => { if (!condition) throw new TypeError(message); };
const refOf = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const keyOf = ref => canonical(ref);
const errorOf = (error, id) => ({ ...(id === undefined ? {} : { id }), code: error.code ?? 'DISCOVERY_INVALID', message: error.message });

function metadata(kind, entry) {
  if (kind === 'modules') return moduleCard(entry);
  const { body } = entry;
  return { ...refOf(entry), title: body.title ?? entry.id, description: body.description ?? '', tags: body.tags ?? [],
    ...(kind === 'skills' ? { tools: Object.keys(body.tools ?? {}) } : {}),
    ...(kind === 'documents' ? { characters: Array.from(body.text ?? '').length } : {}) };
}

function addRange(ranges, start, end) {
  const merged = [];
  for (const range of [...ranges, [start, end]].sort((a, b) => a[0] - b[0])) {
    const previous = merged.at(-1);
    if (previous && range[0] <= previous[1]) previous[1] = Math.max(previous[1], range[1]);
    else merged.push([...range]);
  }
  return merged;
}

/**
 * Read-only native catalog inspection. Cards are discovery evidence, not proof
 * that a source has been read. A validated `found` report requires full character
 * coverage of each cited exact definition; `not_found` requires a clean scan.
 * Receipts live only in this object; they grant neither tool nor task authority.
 */
export class ModuleDiscovery {
  #library;
  #receipts = new Map();

  constructor(library) {
    assert(library && ['list', 'search', 'get', 'latest'].every(name => typeof library[name] === 'function'), 'An AssetLibrary with list/search/get/latest is required');
    this.#library = library;
  }

  #new(kind, request, coverage, errors, cards = []) {
    const record = { receiptId: randomUUID(), kind, request, cards, sources: new Map(), errors, coverage, report: null };
    this.#receipts.set(record.receiptId, record);
    return record;
  }
  #record(receiptId) {
    assert(typeof receiptId === 'string' && this.#receipts.has(receiptId), 'Unknown discovery receipt');
    return this.#receipts.get(receiptId);
  }
  #source(record, ref) {
    const key = keyOf(ref);
    let source = record.sources.get(key);
    if (!source) {
      source = { ref, readComplete: false, characters: null, ranges: [], content: null };
      record.sources.set(key, source);
    }
    return source;
  }
  #snapshot(record) {
    const sources = [...record.sources.values()].map(({ content, ...source }) => source);
    const ready = sources.length > 0 && sources.every(source => source.readComplete);
    const status = record.report?.status ?? (record.cards.length === 0 && record.coverage.complete ? 'not_found' : ready ? 'found' : 'incomplete');
    return clone({ receiptId: record.receiptId, kind: record.kind, request: record.request, status, cards: record.cards, sources,
      errors: record.errors, coverage: record.coverage, report: record.report });
  }

  /** Exact ids are OR recall signals, independent of a free-text query. */
  async query({ kind, query = '', ids = [] } = {}) {
    assert(KINDS.has(kind), `Unknown discovery kind ${kind}`);
    assert(typeof query === 'string', 'Discovery query must be a string');
    assert(Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length), 'Discovery ids must be strings');
    const request = clone({ query, ids: [...new Set(ids)] });
    let listing;
    try {
      // Empty text with explicit ids means exact lookup, not every asset.
      listing = query.trim() || !ids.length ? await this.#library.search(kind, { query, latest: false }) : await this.#library.list(kind);
    } catch (error) {
      return this.#snapshot(this.#new(kind, request, { complete: false, scope: 'kind', valid: 0, invalid: 1 }, [errorOf(error)]));
    }
    const errors = clone(listing.errors ?? []);
    const coverage = { ...clone(listing.coverage ?? {}), complete: listing.coverage?.complete === true && errors.length === 0, scope: 'kind' };
    const candidates = new Set(ids);
    if (query.trim() || !ids.length) for (const entry of listing.entries) candidates.add(entry.id);
    const record = this.#new(kind, request, coverage, errors);
    for (const id of [...candidates].sort()) {
      try {
        // Search/list may contain an older valid revision under a corrupt newer
        // one. Always reselect through the library's fail-closed latest lookup.
        const entry = await this.#library.latest(kind, id);
        record.cards.push({ ...metadata(kind, entry), ...(entry.scope ? { scope: entry.scope } : {}) });
        this.#source(record, refOf(entry));
      } catch (error) {
        if (error.code !== 'PACKAGE_NOT_FOUND' || !coverage.complete) {
          record.errors.push(errorOf(error, id));
          record.coverage.complete = false;
        }
      }
    }
    record.coverage.returned = record.cards.length;
    record.coverage.invalid = record.errors.length;
    return this.#snapshot(record);
  }

  /**
   * Read canonical definition JSON by Unicode code points, not UTF-16 offsets.
   * A receipt restricts refs to its discovered sources. Omitting receiptId makes
   * a fresh exact-reference receipt; it never resolves the ref through latest.
   */
  async read({ receiptId, kind, ref, offset = 0, limit = 4000 } = {}) {
    ref = normalizeExactRef(ref);
    assert(Number.isSafeInteger(offset) && offset >= 0, 'Read offset must be a nonnegative integer');
    assert(Number.isSafeInteger(limit) && limit >= 1 && limit <= 8000, 'Read limit must be between 1 and 8000');
    let record;
    if (receiptId !== undefined) {
      record = this.#record(receiptId);
      assert(kind === undefined || kind === record.kind, 'Receipt kind mismatch');
      assert(record.sources.has(keyOf(ref)), 'Reference was not discovered by this receipt');
    } else {
      assert(KINDS.has(kind), `Unknown discovery kind ${kind}`);
      record = this.#new(kind, { ref }, { complete: true, scope: 'exact-reference', returned: 1, invalid: 0 }, []);
      this.#source(record, ref);
    }
    const source = this.#source(record, ref);
    let content;
    try {
      const entry = this.#library.resolve ? await this.#library.resolve(record.kind, ref) : await this.#library.get(record.kind, ref.id, ref.revision);
      assert(entry.hash === ref.hash, 'Exact package digest mismatch');
      content = canonical(entry.body);
      // Never stitch pagination across two different byte/semantic snapshots.
      assert(source.content === null || source.content === content, 'Source content changed during paginated read');
      if (!record.cards.some(card => keyOf(refOf(card)) === keyOf(ref))) record.cards.push(metadata(record.kind, entry));
    } catch (error) {
      source.readComplete = false;
      source.ranges = [];
      record.report = null;
      record.errors.push(errorOf(error, ref.id));
      record.coverage.complete = false;
      record.coverage.invalid = record.errors.length;
      error.receiptId = record.receiptId;
      throw error;
    }
    source.content = content;
    const characters = Array.from(content);
    source.characters = characters.length;
    const start = Math.min(offset, characters.length);
    const end = Math.min(start + limit, characters.length);
    source.ranges = addRange(source.ranges, start, end);
    source.readComplete = source.ranges.length === 1 && source.ranges[0][0] === 0 && source.ranges[0][1] === characters.length;
    return { receiptId: record.receiptId, kind: record.kind, ref: clone(ref), offset: start, limit, total: characters.length,
      content: characters.slice(start, end).join(''), nextOffset: end < characters.length ? end : null,
      complete: source.readComplete, coverage: clone(record.coverage) };
  }

  receipt(receiptId) { return this.#snapshot(this.#record(receiptId)); }

  /** Validate the Clerk's claimed discovery outcome against its actual reads. */
  report({ receiptId, status, refs = [] } = {}) {
    const record = this.#record(receiptId);
    assert(['found', 'not_found', 'incomplete'].includes(status), 'Invalid discovery report status');
    assert(Array.isArray(refs), 'Report refs must be an array');
    const normalized = refs.map(ref => normalizeExactRef(ref));
    assert(new Set(normalized.map(keyOf)).size === normalized.length, 'Duplicate report references');
    if (status === 'found') {
      assert(normalized.length > 0, 'Found report must cite exact sources');
      for (const ref of normalized) assert(record.sources.get(keyOf(ref))?.readComplete === true, 'Found report requires complete reads of discovered exact sources');
    } else if (status === 'not_found') {
      assert(normalized.length === 0 && record.coverage.complete && record.cards.length === 0, 'Not-found report requires complete coverage and no discovered candidates');
    } else assert(normalized.length === 0, 'Incomplete report must not claim found references');
    record.report = { status, refs: normalized };
    return this.#snapshot(record);
  }
}

import { randomBytes } from 'node:crypto';
import { z } from 'zod';

const HEX = /^[0-9a-f]{64}$/;

/**
 * Integrity anchor for workspace slot files.
 *
 * The workspace is writable by executor roles, so neither the signing key nor
 * the committed head may live there: an attacker could otherwise rewrite a
 * definition and recompute every MAC. This domain stores one tiny record per
 * root outside the workspace. It is an anchor, not a task ledger — all slot
 * content, history and versions stay in `library/task-record/`.
 */
export const anchorDomainSpec = {
  name: 'slot_agents_anchor',
  version: 1,
  layout: 'per-record',
  tables: {
    roots: {
      valueSchema: z.object({
        generation: z.number().int().positive(),
        head: z.string().regex(HEX),
      }),
    },
    keys: {
      valueSchema: z.object({ key: z.string().regex(HEX) }),
    },
  },
};

const openings = new WeakMap();
const domainLocks = new WeakMap();

export class AnchorStore {
  #roots;
  #keys;
  #domain;
  #service;
  #locks;

  constructor(domain, service = null) {
    this.#domain = domain;
    this.#service = service;
    let locks = domainLocks.get(domain);
    if (!locks) domainLocks.set(domain, locks = new Map());
    this.#locks = locks;
    this.#roots = domain.table('roots');
    this.#keys = domain.table('keys');
  }

  static async open(ctx) {
    const service = ctx?.storageDomain;
    if (!service || typeof service.open !== 'function') throw new TypeError('ctx.storageDomain is required');
    const existing = openings.get(service);
    if (existing) return existing;
    const opening = service.open(anchorDomainSpec).then((domain) => new AnchorStore(domain, service));
    openings.set(service, opening);
    try { return await opening; }
    catch (error) { openings.delete(service); throw error; }
  }

  /** Serialize mutations per root across wrappers sharing this domain object. */
  #serial(rootId, fn) {
    const previous = this.#locks.get(rootId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    this.#locks.set(rootId, tail);
    tail.then(() => { if (this.#locks.get(rootId) === tail) this.#locks.delete(rootId); });
    return run;
  }

  async key(rootId) {
    const record = this.#keys.get(rootId);
    return record ? record.key : null;
  }

  async ensureKey(rootId) {
    return this.#serial(rootId, async () => {
      const existing = this.#keys.get(rootId);
      if (existing) return existing.key;
      const key = randomBytes(32).toString('hex');
      await this.#keys.put(rootId, { key });
      return key;
    });
  }

  async read(rootId) {
    const record = this.#roots.get(rootId);
    return record ? { generation: record.generation, head: record.head } : null;
  }

  /**
   * Move the anchor to `generation`. Serialize check + awaited put for wrappers
   * sharing a domain object. This is NOT cross-process CAS: storageDomain has no
   * atomic compare-and-put contract here. SlotStore's root-lifetime filesystem
   * lock excludes cooperating publishers across processes. Callers bypassing
   * that lock must provide their own exclusive ownership.
   */
  async write(rootId, { generation, head }, { expected } = {}) {
    return this.#serial(rootId, async () => {
      if (expected !== undefined) {
        const current = this.#roots.get(rootId);
        const currentGeneration = current?.generation ?? 0;
        if (currentGeneration !== expected) {
          throw new Error(`anchor for '${rootId}' moved from generation ${expected} to ${currentGeneration}; another writer committed`);
        }
      }
      await this.#roots.put(rootId, { generation, head });
    });
  }

  async close() {
    await this.#domain.close();
    if (this.#service) openings.delete(this.#service);
  }
}

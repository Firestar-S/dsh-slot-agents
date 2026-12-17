import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { canonical, clone, hmac, sameDigest, sha256 } from './canonical.js';
import { listDirectory, pathState, readJson, safeSegment, writeJsonAtomic, writeTextAtomic } from './files.js';
import { decodeSnapshot, encodeSnapshot } from './snapshot-codec.js';
import { decodeState, encodeState, isStateEncoded } from './state-codec.js';
import { inventory, removeUnused } from './storage-maintenance.js';
import { taskRecordDir } from './library-paths.js';
import { acquireRootWriterLock } from './writer-lock.js';
export { RootWriterLockError } from './writer-lock.js';

export const OBJECT_FORMAT = 'slot-agents/slot';
export const MANIFEST_FORMAT = 'slot-agents/manifest';
export const ROOT_FORMAT = 'slot-agents/root';
export const STORE_VERSION = 1;

const KIND = /^[a-z][a-z0-9-]{0,31}$/;
const HEX = /^[0-9a-f]{64}$/;
// Every snapshot and history pack stays addressable, but their combined
// size must not determine the resident size of the version index.
const metadataOnly = kind => kind === 'module-state' || kind === 'module-history';

export class SlotStoreError extends Error {}
export class SlotStoreIntegrityError extends SlotStoreError {}
export class SlotStoreNotInitializedError extends SlotStoreError {}

function assertKind(kind) {
  if (typeof kind !== 'string' || !KIND.test(kind)) throw new TypeError('invalid slot kind');
}

function assertRevision(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new TypeError('revision must be a positive integer');
}

function assertId(id) {
  if (typeof id !== 'string' || !id) throw new TypeError('slot id must be a non-empty string');
}

/** File name for one generation; zero padding keeps directory listings ordered. */
const generationFile = (generation) => `${String(generation).padStart(8, '0')}.json`;

/**
 * Durable, append-only slot store for one task root.
 *
 * Guarantees:
 * - one cooperating writer owns the canonical root directory for its lifetime;
 *   a second open/initialize fails, including across local processes;
 * - every version is an immutable, self-describing signed object;
 * - one manifest generation is the single commit point (write objects, write a
 *   new manifest, then advance the external anchor);
 * - the anchor lives outside the workspace, so a writer inside the workspace
 *   can tamper with or roll back files but cannot forge a signed head;
 * - reads verify the hash and MAC against the envelope on every cache miss.
 *
 * This is tamper-evident, not tamper-proof: an attacker with workspace access
 * can still delete files (denial of service). It cannot silently alter a
 * definition, forge a review, or replay an older snapshot.
 */
export class SlotStore {
  /** Manifest written by the last attempt that failed before the anchor moved. */
  #orphanManifest = null;
  #workspace;
  #rootId;
  #rootDir;
  #key;
  #anchor;
  #now;
  #closed = false;
  #closing = false;
  #closePromise;
  #writerLock;
  #pendingRuns = 0;
  #rootAuthenticated = false;
  #queue = Promise.resolve();
  #generation = 0;
  #head = null;
  #active = {};
  #root = null;
  #index = new Map();

  constructor({ workspace, rootId, key, anchor, now = Date.now }) {
    if (typeof workspace !== 'string' || !workspace) throw new TypeError('workspace is required');
    assertId(rootId);
    if (!(typeof key === 'string' || Buffer.isBuffer(key)) || key.length < 32) throw new TypeError('key must be at least 32 bytes');
    if (!anchor || typeof anchor.read !== 'function' || typeof anchor.write !== 'function') throw new TypeError('anchor with read/write is required');
    this.#workspace = workspace;
    this.#rootId = rootId;
    this.#rootDir = taskRecordDir(workspace, safeSegment(rootId, 'rootId'));
    this.#key = key;
    this.#anchor = anchor;
    this.#now = now;
  }

  // Read-only startup hint. Only a MAC-verified, externally anchored head
  // may suppress recovery. Older heads have no hint and require migration.
  static async needsRecovery(options) {
    const store = new SlotStore(options);
    const anchor = await store.#anchor.read(store.#rootId);
    assertRevision(anchor?.generation);
    const head = await store.#readManifest(anchor.generation);
    if (head.rootId !== store.#rootId || !sameDigest(head.head, anchor.head)) {
      throw new SlotStoreIntegrityError('recovery manifest does not match anchor');
    }
    return head.needsRecovery !== false;
  }

  static async open(options) {
    const store = new SlotStore(options);
    try {
      await store.#acquireWriter();
      await store.#load();
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  /** Create the root directory, an empty manifest and the external anchor. */
  static async initialize({ root = {}, ...options }) {
    const store = new SlotStore(options);
    try {
      await store.#acquireWriter();
      const anchor = await store.#anchor.read(store.#rootId);
      if (anchor) throw new SlotStoreError(`root '${store.#rootId}' is already initialized`);
      await mkdir(join(store.#rootDir, 'manifests'), { recursive: true });
      await mkdir(join(store.#rootDir, 'objects'), { recursive: true });
      const rootBody = { ...clone(root), format: ROOT_FORMAT, version: STORE_VERSION, rootId: store.#rootId, createdAt: store.#now() };
      await writeJsonAtomic(join(store.#rootDir, 'root.json'), rootBody);
      const body = {
        format: MANIFEST_FORMAT, version: STORE_VERSION, rootId: store.#rootId,
        generation: 1, prev: null, active: {}, rootHash: sha256(rootBody), updatedAt: store.#now(),
      };
      const head = hmac(store.#key, body);
      const manifest = { ...body, head };
      await writeJsonAtomic(join(store.#rootDir, 'manifests', generationFile(1)), manifest);
      await store.#anchor.write(store.#rootId, { generation: 1, head }, { expected: 0 });
      store.#root = rootBody;
      store.#rootAuthenticated = true;
      store.#generation = 1;
      store.#head = head;
      store.#active = {};
      return store;
    } catch (error) {
      store.close();
      throw error;
    }
  }

  get rootDir() { return this.#rootDir; }

  /** Legacy roots remain readable but must not authorize missing-state recovery. */
  get rootAuthenticated() { return this.#rootAuthenticated; }

  async #acquireWriter() {
    this.#writerLock = await acquireRootWriterLock(this.#rootDir);
    this.#rootDir = this.#writerLock.directory;
  }

  #assertOpen() {
    if (this.#closed || this.#closing) throw new SlotStoreError('store is closed');
    if (!this.#writerLock) throw new SlotStoreError('store must be opened or initialized');
    this.#writerLock.assertOwned();
  }

  async #load() {
    const anchor = await this.#anchor.read(this.#rootId);
    if (!anchor) throw new SlotStoreNotInitializedError(`root '${this.#rootId}' has no anchor; initialize it first`);
    if (!Number.isSafeInteger(anchor.generation) || anchor.generation < 1 || !HEX.test(anchor.head ?? '')) {
      throw new SlotStoreIntegrityError('anchor is malformed');
    }
    const manifest = await this.#readManifest(anchor.generation);
    if (manifest.rootId !== this.#rootId) throw new SlotStoreIntegrityError('manifest root mismatch');
    if (manifest.generation !== anchor.generation) throw new SlotStoreIntegrityError('manifest generation mismatch');
    if (!sameDigest(manifest.head, anchor.head)) throw new SlotStoreIntegrityError('manifest head does not match the external anchor');
    if (anchor.generation > 1) {
      const previous = await this.#readManifest(anchor.generation - 1);
      if (!sameDigest(manifest.prev ?? '', previous.head)) throw new SlotStoreIntegrityError('manifest chain is broken');
    } else if (manifest.prev !== null) {
      throw new SlotStoreIntegrityError('genesis manifest must not have a predecessor');
    }
    this.#root = await readJson(join(this.#rootDir, 'root.json'));
    if (this.#root?.rootId !== this.#rootId) throw new SlotStoreIntegrityError('root.json identity mismatch');
    const genesis = anchor.generation === 1 ? manifest : await this.#readManifest(1);
    if (genesis.rootId !== this.#rootId || genesis.prev !== null) throw new SlotStoreIntegrityError('genesis manifest identity mismatch');
    this.#rootAuthenticated = Object.hasOwn(genesis, 'rootHash');
    if (this.#rootAuthenticated && (!HEX.test(genesis.rootHash ?? '') || !sameDigest(genesis.rootHash, sha256(this.#root)))) {
      throw new SlotStoreIntegrityError('root.json does not match its authenticated genesis hash');
    }
    await this.#scan(manifest);
    for (const [kind, entries] of Object.entries(manifest.active)) {
      for (const [id, ref] of Object.entries(entries)) {
        const entry = this.#index.get(kind)?.get(id)?.get(ref?.r);
        if (!entry) throw new SlotStoreIntegrityError(`active ${kind}/${id}@${ref?.r} is missing`);
        if (!sameDigest(entry.hash, ref.h)) throw new SlotStoreIntegrityError(`active ${kind}/${id}@${ref?.r} hash mismatch`);
      }
    }
    this.#generation = anchor.generation;
    this.#head = anchor.head;
    this.#active = clone(manifest.active);
    // A previous owner may have closed after an unacknowledged anchor failure.
    // Under exclusive ownership, a signed immediate successor whose predecessor
    // is the anchored head is an uncommitted attempt, not a competing publisher.
    // It may be replaced on retry; malformed/foreign files remain fail-closed.
    this.#orphanManifest = null;
    if ((await pathState(join(this.#rootDir, 'manifests', generationFile(anchor.generation + 1)))).exists) {
      try {
        const orphan = await this.#readManifest(anchor.generation + 1);
        if (orphan.rootId === this.#rootId && orphan.prev === anchor.head) {
          this.#orphanManifest = { generation: orphan.generation, head: orphan.head };
        }
      } catch { /* An uncommitted malformed generation is invisible, not reusable. */ }
    }
  }

  async #readManifest(generation) {
    let data;
    try {
      data = await readJson(join(this.#rootDir, 'manifests', generationFile(generation)));
    } catch (error) {
      if (error.code === 'ENOENT') throw new SlotStoreIntegrityError(`manifest generation ${generation} is missing`);
      throw error;
    }
    if (!data || data.format !== MANIFEST_FORMAT || data.version !== STORE_VERSION ||
        data.generation !== generation || !HEX.test(data.head ?? '')) {
      throw new SlotStoreIntegrityError(`manifest generation ${generation} is malformed`);
    }
    const { head, ...body } = data;
    if (!sameDigest(head, hmac(this.#key, body))) throw new SlotStoreIntegrityError(`manifest generation ${generation} failed its MAC`);
    return data;
  }

  #objectDir(kind, id) {
    return join(this.#rootDir, 'objects', safeSegment(kind, 'kind'), safeSegment(id, 'id'));
  }

  #objectPath(kind, id, revision) {
    return join(this.#objectDir(kind, id), `${revision}.json`);
  }

  #verifyObject(data, { kind, id, revision } = {}) {
    if (!data || data.format !== OBJECT_FORMAT || data.version !== STORE_VERSION) throw new SlotStoreIntegrityError('slot object is malformed');
    if (kind !== undefined && data.kind !== kind) throw new SlotStoreIntegrityError('slot kind mismatch');
    if (id !== undefined && data.id !== id) throw new SlotStoreIntegrityError('slot id mismatch');
    if (revision !== undefined && data.revision !== revision) throw new SlotStoreIntegrityError('slot revision mismatch');
    assertKind(data.kind);
    assertId(data.id);
    assertRevision(data.revision);
    const hash = sha256(data.body);
    if (!sameDigest(hash, data.hash)) throw new SlotStoreIntegrityError(`slot ${data.kind}/${data.id}@${data.revision} hash mismatch`);
    const mac = hmac(this.#key, { format: OBJECT_FORMAT, version: STORE_VERSION, kind: data.kind, id: data.id, revision: data.revision, hash });
    if (!sameDigest(mac, data.mac)) throw new SlotStoreIntegrityError(`slot ${data.kind}/${data.id}@${data.revision} failed its MAC`);
    return data;
  }

  #envelope(kind, id, revision, body) {
    const hash = sha256(body);
    const mac = hmac(this.#key, { format: OBJECT_FORMAT, version: STORE_VERSION, kind, id, revision, hash });
    return { format: OBJECT_FORMAT, version: STORE_VERSION, kind, id, revision, body, hash, mac };
  }

  async #loadEnvelope(path, kind) {
    const value = await readJson(path);
    if (!metadataOnly(kind)) return value;
    try { return kind === 'module-state' ? await decodeState(path, value) : await decodeSnapshot(value); }
    catch (cause) { throw new SlotStoreIntegrityError(`invalid compressed snapshot: ${path}`, { cause }); }
  }

  // Recover historical hashes from small authenticated manifests instead of
  // parsing every state body. Uncommitted files still take the strict path.
  async #stateRefs(head) {
    const refs = new Map();
    let current = head;
    while (true) {
      const ref = current.active['module-state']?.[this.#rootId];
      if (ref) refs.set(ref.r, ref.h);
      if (current.generation === 1) break;
      const previous = await this.#readManifest(current.generation - 1);
      if (previous.rootId !== this.#rootId || previous.head !== current.prev) {
        throw new SlotStoreIntegrityError('manifest chain is broken');
      }
      current = previous;
    }
    return refs;
  }

  async #scan(head) {
    let stateRefs;
    const packs = new Map(Object.entries(head.active['module-history'] ?? {}).map(([id, ref]) =>
      [safeSegment(id), { id, ...ref }]));
    this.#index = new Map();
    for (const kindEntry of await listDirectory(join(this.#rootDir, 'objects'))) {
      if (!kindEntry.isDirectory()) continue;
      const kind = kindEntry.name;
      assertKind(kind);
      for (const idEntry of await listDirectory(join(this.#rootDir, 'objects', kind))) {
        if (!idEntry.isDirectory()) continue;
        for (const fileEntry of await listDirectory(join(this.#rootDir, 'objects', kind, idEntry.name))) {
          if (!fileEntry.isFile() || !fileEntry.name.endsWith('.json')) continue;
          const revision = Number(fileEntry.name.slice(0, -5));
          if (!Number.isSafeInteger(revision) || revision < 1) continue;
          const path = join(this.#rootDir, 'objects', kind, idEntry.name, fileEntry.name);
          const pack = kind === 'module-history' && packs.get(idEntry.name);
          if (pack && pack.r === revision && fileEntry.name === `${revision}.json`) {
            this.#remember({ kind, id: pack.id, revision, hash: pack.h, path });
            continue;
          }
          if (kind === 'module-state' && idEntry.name === safeSegment(this.#rootId) &&
              revision !== head.active[kind]?.[this.#rootId]?.r && fileEntry.name === `${revision}.json`) {
            stateRefs ??= await this.#stateRefs(head);
            if (stateRefs.has(revision)) {
              this.#remember({ kind, id: this.#rootId, revision, hash: stateRefs.get(revision), path });
              continue;
            }
          }
          const data = this.#verifyObject(await this.#loadEnvelope(path, kind), { revision });
          if (data.kind !== kind) throw new SlotStoreIntegrityError(`slot kind does not match its directory: ${path}`);
          if (safeSegment(data.id, 'id') !== idEntry.name) throw new SlotStoreIntegrityError(`slot id does not match its directory: ${path}`);
          const info = await pathState(path);
          this.#remember({ kind, id: data.id, revision, hash: data.hash, body: data.body, path, mtimeMs: info.mtimeMs, size: info.size });
        }
      }
    }
  }

  #remember(entry) {
    let byId = this.#index.get(entry.kind);
    if (!byId) this.#index.set(entry.kind, byId = new Map());
    let byRevision = byId.get(entry.id);
    if (!byRevision) byId.set(entry.id, byRevision = new Map());
    // Both startup and successful commits enter through here. The index stores
    // the verified identity, never an envelope or body for module objects.
    const { kind, id, revision, hash, path } = entry;
    byRevision.set(revision, metadataOnly(kind) ? { kind, id, revision, hash, path } : entry);
  }

  async #readObject(kind, id, revision) {
    const entry = this.#index.get(kind)?.get(id)?.get(revision);
    if (!entry) throw new SlotStoreError(`unknown slot ${kind}/${id}@${revision}`);
    const state = await pathState(entry.path);
    if (!state.exists) throw new SlotStoreIntegrityError(`slot ${kind}/${id}@${revision} disappeared`);
    const uncached = metadataOnly(kind);
    if (!uncached && state.mtimeMs === entry.mtimeMs && state.size === entry.size) return entry.body;
    const data = this.#verifyObject(await this.#loadEnvelope(entry.path, kind), { kind, id, revision });
    if (uncached) {
      // A valid MAC alone cannot replace the revision pinned at scan or commit.
      if (!sameDigest(data.hash, entry.hash)) throw new SlotStoreIntegrityError(`slot ${kind}/${id}@${revision} changed`);
      return data.body;
    }
    entry.body = data.body; entry.hash = data.hash; entry.mtimeMs = state.mtimeMs; entry.size = state.size;
    return data.body;
  }

  async get(kind, id, revision) {
    this.#assertOpen();
    assertKind(kind); assertId(id); assertRevision(revision);
    return clone(await this.#readObject(kind, id, revision));
  }

  /** Current active version reference, or undefined. */
  activeRef(kind, id) {
    this.#assertOpen();
    assertKind(kind); assertId(id);
    const ref = this.#active[kind]?.[id];
    return ref ? { revision: ref.r, hash: ref.h } : undefined;
  }

  async active(kind, id) {
    const ref = this.activeRef(kind, id);
    return ref ? this.get(kind, id, ref.revision) : undefined;
  }

  list(kind, id) {
    this.#assertOpen();
    assertKind(kind); assertId(id);
    return [...(this.#index.get(kind)?.get(id) ?? new Map()).values()]
      .map(({ revision, hash }) => ({ revision, hash }))
      .sort((a, b) => a.revision - b.revision);
  }

  activeAll(kind) {
    this.#assertOpen();
    assertKind(kind);
    return Object.entries(this.#active[kind] ?? {})
      .map(([id, ref]) => ({ id, revision: ref.r, hash: ref.h }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  root() {
    this.#assertOpen();
    return clone(this.#root);
  }

  snapshot() {
    this.#assertOpen();
    return { rootId: this.#rootId, generation: this.#generation, head: this.#head, active: clone(this.#active) };
  }

  /**
   * Run one atomic commit. Callback writes are buffered; nothing becomes
   * visible until every object, the new manifest and the anchor are written.
   * A callback failure leaves the previous generation unchanged. Commit errors
   * may leave orphan objects or an already-advanced anchor (lost acknowledgement);
   * reload reconciles the durable outcome before another transaction can run.
   */
  transaction(fn, { needsRecovery } = {}) {
    this.#assertOpen();
    if (typeof fn !== 'function') throw new TypeError('transaction requires a function');
    this.#pendingRuns++;
    const run = this.#queue.then(() => this.#run(fn, needsRecovery)).finally(() => { this.#pendingRuns--; });
    this.#queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async #run(fn, needsRecovery) {
    // Work accepted before close() drains while ownership is still held.
    if (this.#closed) throw new SlotStoreError('store is closed');
    this.#writerLock.assertOwned();
    const tx = new Transaction(this);
    const result = await fn(tx);
    try {
      await this.#commit(tx, needsRecovery);
    } catch (error) {
      // A failed write can leave immutable orphan versions, or an anchor that
      // advanced before its acknowledgement failed. Reconcile both before any
      // subsequent transaction allocates revisions or overwrites a manifest.
      try { await this.#load(); }
      catch { this.#closed = true; }
      throw error;
    }
    return result;
  }

  async #commit(tx, needsRecovery) {
    this.#writerLock.assertOwned();
    const generation = this.#generation + 1;
    // Reusing an existing revision (including an orphan after anchor failure)
    // skips the pending-object write loop. Verify touched module refs before
    // publishing them, without loading all unrelated active history entries.
    for (const { kind, id, revision } of tx.reused()) await this.#readObject(kind, id, revision);
    for (const object of tx.pending()) {
      const path = this.#objectPath(object.kind, object.id, object.revision);
      const state = await pathState(path);
      if (state.exists) {
        // Never overwrite an existing version. Re-verify it so a planted file
        // cannot masquerade as the version we are about to commit.
        const existing = this.#verifyObject(await this.#loadEnvelope(path, object.kind), object);
        if (!sameDigest(existing.hash, object.hash)) throw new SlotStoreIntegrityError('slot revision content collision');
      } else if (object.kind === 'module-state') {
        await writeTextAtomic(path, await encodeState(path, object.envelope, true));
      } else if (metadataOnly(object.kind)) {
        await writeTextAtomic(path, await encodeSnapshot(object.envelope));
      } else {
        await writeJsonAtomic(path, object.envelope);
      }
      const info = await pathState(path);
      object.mtimeMs = info.mtimeMs;
      object.size = info.size;
    }
    const body = {
      format: MANIFEST_FORMAT, version: STORE_VERSION, rootId: this.#rootId,
      ...(typeof needsRecovery === 'boolean' ? { needsRecovery } : {}),
      generation, prev: this.#head, active: tx.activeSnapshot(), updatedAt: this.#now(),
    };
    const head = hmac(this.#key, body);
    const manifest = { ...body, head };
    const manifestPath = join(this.#rootDir, 'manifests', generationFile(generation));
    const existing = await pathState(manifestPath);
    if (existing.exists) {
      const previous = await readJson(manifestPath);
      const sameAttempt = this.#orphanManifest?.generation === generation && previous?.head === this.#orphanManifest.head;
      const sameContent = canonical({ ...body, head }) === canonical(previous);
      if (!sameAttempt && !sameContent) {
        // Another writer already produced this generation. Refuse before
        // overwriting its manifest: an overwritten manifest breaks the chain.
        throw new SlotStoreIntegrityError(`manifest generation ${generation} already exists and belongs to another commit`);
      }
    }
    await writeJsonAtomic(manifestPath, manifest);
    this.#orphanManifest = { generation, head };
    // External anchor is the commit point. Until it moves, the new generation
    // (and any orphan objects) is invisible to reopen. The lifetime writer lock
    // excludes competing publishers; expected is an extra stale-head check, not
    // a claim of cross-process atomic CAS by arbitrary anchor adapters.
    await this.#anchor.write(this.#rootId, { generation, head }, { expected: this.#generation });
    this.#orphanManifest = null;
    for (const object of tx.pending()) this.#remember({
      kind: object.kind, id: object.id, revision: object.revision, hash: object.hash, body: object.body,
      path: this.#objectPath(object.kind, object.id, object.revision), mtimeMs: object.mtimeMs, size: object.size,
    });
    this.#generation = generation;
    this.#head = head;
    this.#active = tx.activeSnapshot();
  }

  /** Convenience: move the active pointer to an already-signed revision. */
  activate(kind, id, revision) {
    return this.transaction((tx) => { tx.setActive(kind, id, revision); });
  }

  /**
   * Replace the whole active pointer set in one commit. Because versions are
   * immutable, this is a true rollback: content and history survive, only the
   * pointers move. Used when a multi-step role action must be undone.
   */
  restoreActive(active) {
    return this.transaction((tx) => { tx.replaceActive(active); });
  }

  // Maintenance shares the transaction queue and lifetime writer lock. It never
  // moves the external anchor: only the physical representation may change.
  storageMaintenance(action = 'stats') {
    this.#assertOpen();
    if (!['stats', 'verify', 'migrate', 'clean'].includes(action)) throw new TypeError('Unknown storage action');
    this.#pendingRuns++;
    const run = this.#queue.then(async () => {
      this.#writerLock.assertOwned();
      if (action !== 'stats') await this.verify({ deep: true });
      let report = await inventory(this.#rootDir);
      if (action === 'migrate') {
        for (const revisions of this.#index.get('module-state')?.values() ?? []) {
          for (const revision of [...revisions.keys()].sort((a, b) => a - b)) {
            const entry = revisions.get(revision);
            const raw = await readJson(entry.path);
            if (isStateEncoded(raw)) continue;
            const envelope = this.#verifyObject(await decodeSnapshot(raw), entry);
            if (!sameDigest(entry.hash, envelope.hash)) throw new SlotStoreIntegrityError('Migration source changed');
            const text = await encodeState(entry.path, envelope, true);
            // Validate persisted dependencies and round-trip before replacing even one file.
            const decoded = await decodeState(entry.path, JSON.parse(text));
            this.#verifyObject(decoded, entry);
            if (!sameDigest(decoded.hash, entry.hash)) throw new SlotStoreIntegrityError('Migration mismatch');
            this.#writerLock.assertOwned();
            await writeTextAtomic(entry.path, text);
          }
        }
        await this.verify({ deep: true });
        report = await inventory(this.#rootDir);
      } else if (action === 'clean') {
        await removeUnused(this.#rootDir, report.unused, () => this.#writerLock.assertOwned());
        report = await inventory(this.#rootDir);
      }
      return { ok: true, generation: this.#generation, ...report.stats };
    }).finally(() => { this.#pendingRuns--; });
    this.#queue = run.catch(() => {});
    return run;
  }

  async verify({ deep = false } = {}) {
    this.#assertOpen();
    const anchor = await this.#anchor.read(this.#rootId);
    if (!anchor || anchor.generation !== this.#generation || !sameDigest(anchor.head, this.#head)) {
      throw new SlotStoreIntegrityError('store no longer matches the external anchor');
    }
    if (deep) {
      let head = null;
      for (let generation = 1; generation <= this.#generation; generation++) {
        const manifest = await this.#readManifest(generation);
        if ((manifest.prev ?? null) !== head) throw new SlotStoreIntegrityError(`manifest chain breaks at generation ${generation}`);
        head = manifest.head;
      }
      if (!sameDigest(head ?? '', this.#head)) throw new SlotStoreIntegrityError('manifest chain does not end at the active head');
    }
    if (deep) {
      for (const [kind, ids] of this.#index) if (metadataOnly(kind)) {
        for (const [id, revisions] of ids) for (const revision of revisions.keys()) {
          if (revision !== this.#active[kind]?.[id]?.r) await this.#readObject(kind, id, revision);
        }
      }
    }
    for (const [kind, entries] of Object.entries(this.#active)) {
      for (const [id, ref] of Object.entries(entries)) {
        const body = await this.#readObject(kind, id, ref.r);
        if (!sameDigest(sha256(body), ref.h)) throw new SlotStoreIntegrityError(`active ${kind}/${id}@${ref.r} changed`);
      }
    }
    return { ok: true, rootId: this.#rootId, generation: this.#generation, head: this.#head };
  }

  /**
   * Reject new work immediately. Idle close releases synchronously (legacy
   * close(); open() callers stay valid); await close() to drain accepted writes.
   * Never release while an in-flight commit can still publish workspace files.
   */
  close() {
    if (this.#closePromise) return this.#closePromise;
    this.#closing = true;
    const release = () => {
      this.#closed = true;
      this.#writerLock?.release();
      this.#writerLock = null;
    };
    if (this.#pendingRuns === 0) {
      release();
      this.#closePromise = Promise.resolve();
    } else {
      this.#closePromise = this.#queue.then(release);
    }
    return this.#closePromise;
  }

  /** Used by Transaction; not part of the public surface. */
  _internals() {
    return {
      index: this.#index,
      active: this.#active,
      readObject: (kind, id, revision) => this.#readObject(kind, id, revision),
      envelope: (kind, id, revision, body) => this.#envelope(kind, id, revision, body),
    };
  }
}

class Transaction {
  #store;
  #pending = [];
  #byKey = new Map();
  #reused = new Set();
  #active;

  constructor(store) {
    this.#store = store;
    this.#active = clone(store._internals().active);
  }

  #lookup(kind, id, revision) {
    const pending = this.#byKey.get(`${kind}\u0000${id}\u0000${revision}`);
    if (pending) return pending;
    return this.#store._internals().index.get(kind)?.get(id)?.get(revision);
  }

  #revisionOf(kind, id) {
    const revisions = [...(this.#store._internals().index.get(kind)?.get(id)?.keys() ?? [])];
    for (const object of this.#pending) if (object.kind === kind && object.id === id) revisions.push(object.revision);
    return revisions.length ? Math.max(...revisions) : 0;
  }

  async get(kind, id, revision) {
    assertKind(kind); assertId(id); assertRevision(revision);
    const found = this.#lookup(kind, id, revision);
    if (!found) throw new SlotStoreError(`unknown slot ${kind}/${id}@${revision}`);
    // Only staged writes and ordinary cached kinds have a resident body.
    if (Object.hasOwn(found, 'body')) return clone(found.body);
    return clone(await this.#store._internals().readObject(kind, id, revision));
  }

  activeRef(kind, id) {
    assertKind(kind); assertId(id);
    const ref = this.#active[kind]?.[id];
    return ref ? { revision: ref.r, hash: ref.h } : undefined;
  }

  async active(kind, id) {
    const ref = this.activeRef(kind, id);
    return ref ? this.get(kind, id, ref.revision) : undefined;
  }

  /**
   * Append a version. Identical content reuses its existing revision, so a
   * no-op revise never invalidates a signature. Returns {revision, hash}.
   */
  put(kind, id, body) {
    assertKind(kind); assertId(id);
    const normalized = clone(body);
    const hash = sha256(normalized);
    const existing = [...(this.#store._internals().index.get(kind)?.get(id)?.entries() ?? [])]
      .find(([, entry]) => sameDigest(entry.hash, hash));
    if (existing) {
      const [revision, entry] = existing;
      this.setActive(kind, id, revision);
      return { revision, hash: entry.hash };
    }
    const duplicate = this.#pending.find((object) => object.kind === kind && object.id === id && sameDigest(object.hash, hash));
    if (duplicate) {
      this.setActive(kind, id, duplicate.revision);
      return { revision: duplicate.revision, hash: duplicate.hash };
    }
    const revision = this.#revisionOf(kind, id) + 1;
    const envelope = this.#store._internals().envelope(kind, id, revision, normalized);
    const object = { kind, id, revision, hash, body: normalized, envelope };
    this.#pending.push(object);
    this.#byKey.set(`${kind}\u0000${id}\u0000${revision}`, object);
    this.setActive(kind, id, revision);
    return { revision, hash };
  }

  setActive(kind, id, revision) {
    assertKind(kind); assertId(id); assertRevision(revision);
    const found = this.#lookup(kind, id, revision);
    if (!found) throw new SlotStoreError(`cannot activate missing slot ${kind}/${id}@${revision}`);
    if (!Object.hasOwn(found, 'body')) this.#reused.add(found);
    (this.#active[kind] ??= {})[id] = { r: revision, h: found.hash };
  }

  replaceActive(active) {
    if (!active || typeof active !== 'object' || Array.isArray(active)) throw new TypeError('active must be a plain object');
    const next = {};
    for (const [kind, entries] of Object.entries(active)) {
      assertKind(kind);
      if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new TypeError('active entries must be plain objects');
      for (const [id, ref] of Object.entries(entries)) {
        assertId(id);
        assertRevision(ref?.r);
        const found = this.#lookup(kind, id, ref.r);
        if (!found || !sameDigest(found.hash, ref.h)) throw new SlotStoreError(`cannot restore missing slot ${kind}/${id}@${ref.r}`);
        if (!Object.hasOwn(found, 'body')) this.#reused.add(found);
        (next[kind] ??= {})[id] = { r: ref.r, h: found.hash };
      }
    }
    this.#active = clone(next);
  }

  removeActive(kind, id) {
    assertKind(kind); assertId(id);
    if (this.#active[kind]) delete this.#active[kind][id];
  }

  *reused() {
    for (const { kind, id, revision } of this.#reused) {
      if (this.#active[kind]?.[id]?.r === revision) yield { kind, id, revision };
    }
  }

  pending() { return [...this.#pending]; }

  activeSnapshot() { return clone(this.#active); }
}

import { join } from 'node:path';
import { CALL_TERMINAL, DELIVERY_PENDING } from '../core/taxonomy.js';
import { stageHistory, readHistory, validateHistory } from './call-history.js';
import { clone } from '../store/canonical.js';
import { createSerialQueue } from '../store/queue.js';
import { pathState } from '../store/files.js';
import { taskRecordDir } from '../store/library-paths.js';
import { SlotStore } from '../store/slot-store.js';
import { emptyModuleRecord, validateModuleRecord } from './module-state.js';

/**
 * Native root over one append-only slot journal.
 *
 * Every save appends one immutable `module-state` revision in the same
 * SlotStore transaction that advances the manifest and external anchor. The
 * record contains instances, calls, deliveries, sessions and the task-ledger
 * projection, so there is exactly one commit point for native runtime state.
 * Completed archived calls may additionally write signed `module-history`
 * packs in that same transaction; the hot record keeps only their references.
 * The former separate task-record ledger and module-state envelope are gone.
 */
export class ModuleStore {
  constructor({ workspace, rootId, key, store, record }) {
    this.workspace = workspace; this.rootId = rootId; this.key = key;
    this.store = store; this.record = record;
    this.serialize = createSerialQueue(); this.closed = false;
  }
  static rootFile(workspace, rootId) { return join(taskRecordDir(workspace, rootId), 'root.json'); }
  static async exists({ workspace, rootId }) { return (await pathState(ModuleStore.rootFile(workspace, rootId))).exists; }
  static async needsRecovery({ workspace, rootId, anchor }) {
    if (!await this.exists({ workspace, rootId })) return false;
    const key = await anchor.key(rootId);
    if (!key) throw new Error('Module root anchor unavailable');
    return SlotStore.needsRecovery({ workspace, rootId, anchor, key });
  }
  static async initialize({ workspace, rootId, key, anchor, module, cwd = '', now = Date.now }) {
    const record = emptyModuleRecord({ rootId, module, cwd, now: now() });
    const store = await SlotStore.initialize({
      workspace, rootId, key, anchor,
      root: { runtimeFormat: 'slot-agents/module-root', runtimeVersion: 2, module: record.module, cwd, createdAt: now() },
      now,
    });
    try {
      const result = new ModuleStore({ workspace, rootId, key, store, record });
      await result.save(record);
      return result;
    } catch (error) { await store.close(); throw error; }
  }
  static async open({ workspace, rootId, key, anchor, now = Date.now }) {
    const store = await SlotStore.open({ workspace, rootId, key, anchor, now });
    try {
      const root = store.root();
      if (root.runtimeFormat !== 'slot-agents/module-root' || root.runtimeVersion !== 2) {
        throw new Error('Legacy native root requires a new Slot Agents session; automatic migration is not supported');
      }
      const ref = store.activeRef('module-state', rootId);
      if (!ref) throw new Error('Native root has no module-state commit');
      const record = validateModuleRecord(await store.get('module-state', rootId, ref.revision));
      if (record.rootId !== rootId) throw new Error('Module state root mismatch');
      validateHistory(record, store);
      return new ModuleStore({ workspace, rootId, key, store, record });
    } catch (error) { await store.close(); throw error; }
  }
  static async discover({ workspace, rootId, key, anchor }) {
    if (!await this.exists({ workspace, rootId })) return null;
    const resolved = key ?? await anchor.key(rootId);
    if (!resolved) throw new Error('Module root anchor unavailable');
    return this.open({ workspace, rootId, key: resolved, anchor });
  }
  save(record = this.record, { cool = false, busy = [] } = {}) {
    if (this.closed) return Promise.reject(new Error('Module store closed'));
    const snapshot = validateModuleRecord(record);
    snapshot.updatedAt = Date.now();
    const needsRecovery = Boolean(snapshot.paused ||
      snapshot.notifications?.some(item => item.state === 'pending') ||
      snapshot.deliveries.some(item => DELIVERY_PENDING.has(item.state)) ||
      snapshot.moduleCalls.some(call => !CALL_TERMINAL.has(call.status)) ||
      snapshot.moduleInstances.some(item => item.status === 'creating') ||
      snapshot.requests.some(item => ['open', 'escalated'].includes(item.status)) ||
      snapshot.queries?.some(item => ['searching', 'running'].includes(item.status)));
    const live = record;
    const run = async () => {
      let publish = null;
      await this.store.transaction(tx => {
        if (cool) publish = stageHistory(tx, snapshot, busy);
        if (publish) validateHistory(snapshot);
        tx.put('module-state', this.rootId, snapshot);
      }, { needsRecovery });
      // Cooling is visible only after the anchored transaction committed. Apply
      // the exact staged projection to the caller-held object as well as the
      // store's own snapshot; a failed save leaves the hot object untouched.
      if (publish) publish(live);
      live.updatedAt = snapshot.updatedAt;
      this.record = clone(snapshot);
      return this.record;
    };
    return this.serialize(run);
  }
  /** Read exact cooled call records on demand. Never hydrates live state. */
  async readHistory(callIds) {
    return readHistory(this.store, this.record, callIds);
  }
  async close() {
    this.closed = true;
    await this.serialize(async () => {});
    await this.store.close();
  }
}

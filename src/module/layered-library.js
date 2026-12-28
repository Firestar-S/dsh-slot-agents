import { isAbsolute, resolve } from 'node:path';
import { AssetLibrary } from './assets.js';
import { normalizeExactRef } from './ports.js';

// All mutations, including quarantine, remain bound to the workspace store.
// Never search arbitrary parents of the workspace for executable packages.
export class LayeredLibrary extends AssetLibrary {
  #shared;
  constructor({ workspace, globalLibrary }) {
    super({ workspace });
    if (!globalLibrary) return;
    if (!isAbsolute(globalLibrary)) throw new TypeError('globalLibrary must be an absolute path');
    if (resolve(globalLibrary) !== this.store.root) this.#shared = new AssetLibrary({ workspace, root: globalLibrary });
  }
  async #lookup(local, shared, hash) {
    let entry;
    try { entry = await local(); }
    catch (error) {
      if (!this.#shared || error.code !== 'PACKAGE_NOT_FOUND') throw error;
    }
    if (entry && (!hash || entry.hash === hash)) return { ...entry, scope: 'workspace' };
    if (!this.#shared) throw new Error('Package digest mismatch');
    try { return { ...await shared(this.#shared), scope: 'global' }; }
    catch (error) {
      if (entry && error.code === 'PACKAGE_NOT_FOUND') throw new Error('Package digest mismatch');
      throw error;
    }
  }
  latest(kind, id) {
    return this.#lookup(() => super.latest(kind, id), lib => lib.latest(kind, id));
  }
  get(kind, id, revision) {
    return this.#lookup(() => super.get(kind, id, revision), lib => lib.get(kind, id, revision));
  }
  resolve(kind, reference, options) {
    const ref = normalizeExactRef(reference);
    return this.#lookup(() => super.get(kind, ref.id, ref.revision, options), lib => lib.resolve(kind, ref, options), ref.hash);
  }
  async list(kind) {
    const local = await super.list(kind);
    const shared = await this.#shared?.list(kind);
    const taken = new Set([...local.entries, ...local.errors].map(item => item.id));
    const merge = key => [
      ...local[key].map(item => ({ ...item, scope: 'workspace' })),
      ...(shared?.[key] ?? []).filter(item => !taken.has(item.id)).map(item => ({ ...item, scope: 'global' })),
    ];
    const entries = merge('entries'), errors = merge('errors');
    return { entries, errors, coverage: { ...local.coverage, complete: !errors.length, valid: entries.length, invalid: errors.length } };
  }
}

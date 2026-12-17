import { readdir, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { CATALOG_KINDS, libraryRoot } from './library-paths.js';

const categories = [...new Set(Object.values(CATALOG_KINDS))];

/**
 * Find (and optionally remove) empty package id directories. Publication creates
 * `<category>/<id>/`; quarantine moves the last revision directory to `.trash`
 * but leaves the id directory empty. Removal is deliberately conservative:
 * `rmdir` only succeeds on an empty directory, so a live `.writer.lock`, a crash
 * staging directory, or a concurrent publication keeps the path in place.
 */
export async function pruneEmptyPackageDirs(workspace, { apply = false } = {}) {
  const root = libraryRoot(workspace);
  const empty = [], removed = [], errors = [];
  for (const category of categories) {
    const dir = join(root, category);
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); }
    catch (error) {
      if (error.code !== 'ENOENT') errors.push({ path: dir, message: error.message });
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const idPath = join(dir, entry.name);
      let children;
      try { children = await readdir(idPath); }
      catch (error) {
        if (error.code !== 'ENOENT') errors.push({ path: idPath, message: error.message });
        continue;
      }
      if (children.length) continue;
      empty.push(idPath);
      if (!apply) continue;
      try { await rmdir(idPath); removed.push(idPath); }
      catch (error) {
        if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) errors.push({ path: idPath, message: error.message });
      }
    }
  }
  return { root, empty, removed, errors, applied: apply };
}

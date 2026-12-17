import { lstat, realpath, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { listDirectory, readJson } from './files.js';
import { contentRefs } from './state-codec.js';

// Enumerate physical files, not just active references: an interrupted commit
// may have published a revision before its manifest. Never follow links.
export async function inventory(root) {
  const stats = { bytes: 0, files: 0, revisions: 0, contentBytes: 0, unusedBytes: 0, unusedFiles: 0 };
  const content = new Map(), live = new Set();
  async function visit(dir, parts) {
    if (parts.length > 6) throw new Error('Unexpected storage directory depth');
    for (const entry of await listDirectory(dir)) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { await visit(path, [...parts, entry.name]); continue; }
      if (!entry.isFile()) throw new Error('Unexpected non-regular storage entry');
      const info = await lstat(path);
      if (!info.isFile()) throw new Error('Storage entry changed');
      stats.bytes += info.size;
      stats.files++;
      if (parts.length === 1 && parts[0] === 'content' && /^[a-f0-9]{64}\.json$/.test(entry.name)) {
        stats.contentBytes += info.size;
        content.set(entry.name.slice(0, -5), info);
      }
      if (parts.length === 3 && parts[0] === 'objects' && parts[1] === 'module-state' && entry.name.endsWith('.json')) {
        stats.revisions++;
        for (const hash of contentRefs(await readJson(path))) live.add(hash);
      }
    }
  }
  await visit(root, []);
  for (const hash of live) {
    if (!content.delete(hash)) throw new Error('Missing referenced snapshot content');
  }
  stats.unusedFiles = content.size;
  for (const info of content.values()) stats.unusedBytes += info.size;
  return { stats, unused: content };
}

export async function removeUnused(root, unused, assertOwner) {
  const dir = resolve(root, 'content');
  for (const [hash, expected] of unused) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid content name');
    const path = join(dir, `${hash}.json`);
    const actual = await lstat(path);
    if (!actual.isFile() || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.ctimeMs !== expected.ctimeMs || await realpath(path) !== path) {
      throw new Error('Content changed during cleanup');
    }
    assertOwner();
    await unlink(path);
  }
}

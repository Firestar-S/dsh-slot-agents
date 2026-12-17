import { randomBytes } from 'node:crypto';
import { mkdir, open, readdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Map an arbitrary id to one path segment without collisions.
 * Safe ids stay readable; everything else is base64url-encoded behind a
 * prefix that cannot occur in a safe id (`~` is not in SAFE).
 */
export function safeSegment(value, label = 'id') {
  if (typeof value !== 'string' || !value || value.length > 120) throw new TypeError(`${label} must be a non-empty string (at most 120 characters)`);
  if (value === '.' || value === '..') throw new TypeError(`${label} must not be a relative path segment`);
  if (SAFE.test(value)) return value;
  const encoded = Buffer.from(value, 'utf8').toString('base64url');
  if (encoded.length > 200) throw new TypeError(`${label} is too long after encoding`);
  return `~b64~${encoded}`;
}

async function fsyncDirectory(path) {
  let handle;
  try {
    handle = await open(path, 'r');
    await handle.sync();
  } catch (error) {
    // Directory fsync is unsupported on some platforms/filesystems; the rename
    // itself is still atomic. Only ignore the explicit unsupported cases.
    if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'].includes(error.code)) throw error;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Write one file atomically: temp file, fsync, rename, fsync directory. */
export async function writeTextAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  const handle = await open(tmp, 'wx', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, path);
  } catch (error) {
    // Leave no temp litter when rename fails (e.g. cross-device or permissions).
    await import('node:fs/promises').then(({ rm }) => rm(tmp, { force: true })).catch(() => {});
    throw error;
  }
  await fsyncDirectory(dirname(path));
}

export async function writeJsonAtomic(path, value) {
  await writeTextAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export async function readText(path) {
  return readFile(path, 'utf8');
}

export async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

export async function pathState(path) {
  try {
    const info = await stat(path);
    return { exists: true, mtimeMs: info.mtimeMs, size: info.size };
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, mtimeMs: 0, size: 0 };
    throw error;
  }
}

export async function listDirectory(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export { join };

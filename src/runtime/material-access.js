import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_ENTRIES = 4096;
const unavailable = () => new Error('Material unavailable or outside the authorized scope');

// Grants and requests use the same portable, segment-based namespace. Never
// resolve .., accept drive-relative paths, NTFS streams or Win32 device names.
function normalize(value) {
  if (typeof value !== 'string' || !value || value.length > 512 || !value.isWellFormed()) throw unavailable();
  const path = value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/$/, '');
  const parts = path.split('/');
  if (parts.some(part => !part || /[. ]$|[\x00-\x1f<>:"|?*]/.test(part) ||
    /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$) *(?:\.|$)/i.test(part)) ||
    /^library\/task-record(?:\/|$)/i.test(path)) throw unavailable();
  return path;
}

export function validateMaterials(materials) {
  if (!Array.isArray(materials) || !materials.length || materials.length > 128) throw new Error('materials requires 1–128 workspace-relative paths');
  return [...new Set(Array.from(materials, normalize))];
}

// The workspace itself is trusted. Require the actual spelling of each child
// (including on Windows) so short names cannot alias the internal record tree.
async function inspect(base, path) {
  let target = base, stat;
  for (const part of path.split('/')) {
    target = join(target, part);
    stat = await lstat(target, { bigint: true });
    if (stat.isSymbolicLink() || await realpath(target) !== target) throw unavailable();
  }
  if (!stat.isDirectory() && !(stat.isFile() && stat.nlink === 1n)) throw unavailable();
  return { path, target, stat, type: stat.isDirectory() ? 'directory' : 'file' };
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.ctimeNs === b.ctimeNs;
}

async function bytesOf(base, entry) {
  if (entry.type !== 'file' || entry.stat.size > MAX_BYTES) throw unavailable();
  const file = await open(entry.target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !sameFile(entry.stat, stat)) throw unavailable();
    const bytes = Buffer.alloc(Number(stat.size));
    for (let pos = 0; pos < bytes.length;) {
      const { bytesRead } = await file.read(bytes, pos, bytes.length - pos, pos);
      if (!bytesRead) throw unavailable();
      pos += bytesRead;
    }
    if (!sameFile(stat, (await inspect(base, entry.path)).stat)) throw unavailable();
    return bytes;
  } finally { await file.close(); }
}

function image(bytes) {
  let mimeType;
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') mimeType = 'image/png';
  else if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') mimeType = 'image/jpeg';
  else if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('latin1'))) mimeType = 'image/gif';
  else if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') mimeType = 'image/webp';
  else throw unavailable();
  return { mimeType, data: bytes.toString('base64') };
}

async function textOf(base, entry) {
  const bytes = await bytesOf(base, entry);
  if (bytes.includes(0)) throw unavailable();
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function* children(base, parent, budget) {
  if (parent.type !== 'directory') throw unavailable();
  const names = [];
  for await (const item of await opendir(parent.target)) {
    if (--budget.entries < 0) throw unavailable();
    if (!item.name.includes('\\') && !item.name.includes('\ufffd')) names.push(item.name);
  }
  if (!sameFile(parent.stat, (await inspect(base, parent.path)).stat)) throw unavailable();
  for (const name of names.sort()) {
    let child;
    try { child = await inspect(base, normalize(`${parent.path}/${name}`)); }
    catch { continue; } // Do not disclose names of unsafe or inaccessible children.
    yield child;
  }
}

async function* matches(base, entry, query, budget) {
  if (entry.type === 'directory') {
    for await (const child of children(base, entry, budget)) yield* matches(base, child, query, budget);
    return;
  }
  if (entry.stat.size > MAX_BYTES) return;
  budget.bytes -= Number(entry.stat.size);
  if (budget.bytes < 0) throw unavailable();
  let text;
  try { text = await textOf(base, entry); } catch { return; }
  let line = 0;
  for (const [value] of text.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    line++;
    const at = value.indexOf(query);
    if (at >= 0) yield { path: entry.path, line, text: value.slice(Math.max(0, at - 96), at + query.length + 96).trimEnd().toWellFormed() };
  }
}

async function* results(base, roots, path, operation, query) {
  const budget = { entries: MAX_ENTRIES, bytes: 32 * 1024 * 1024 };
  const entries = await Promise.all((path ? [path] : roots).map(name => inspect(base, name)));
  for (const entry of entries) {
    if (operation === 'list') {
      if (!path) yield { path: entry.path, type: entry.type };
      else for await (const child of children(base, entry, budget)) yield { path: child.path, type: child.type };
    } else if (path || !roots.some(root => entry.path.startsWith(`${root}/`))) {
      yield* matches(base, entry, query, budget);
    }
  }
}

// No filesystem errors, source paths, spill files or host-specific details leave
// this boundary. Offsets count Unicode code points for read, result rows otherwise.
export async function accessMaterial(workspace, materials, request) {
  try {
    const roots = validateMaterials(materials);
    const { operation, query, offset = 0, limit = 4096 } = request;
    if (!isAbsolute(workspace) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 8192) throw unavailable();
    const path = request.path === undefined ? undefined : normalize(request.path);
    if (path && !roots.some(root => path === root || path.startsWith(`${root}/`))) throw unavailable();
    const base = await realpath(workspace);
    if (operation === 'image' || operation === 'read') {
      if (!path) throw unavailable();
      const entry = await inspect(base, path);
      if (operation === 'image') return image(await bytesOf(base, entry));
      let index = 0, text = '';
      for (const character of await textOf(base, entry)) {
        if (index++ < offset) continue;
        if (index > offset + limit) return { path, text, truncated: true, nextOffset: offset + limit };
        text += character;
      }
      return { path, text, truncated: false, nextOffset: null };
    }
    if (operation !== 'list' && operation !== 'search') throw unavailable();
    if (operation === 'search' && (typeof query !== 'string' || !query.trim() || query.length > 256 || /[\r\n]/.test(query))) throw unavailable();
    const items = [];
    let index = 0;
    for await (const item of results(base, roots, path, operation, query)) {
      if (index++ < offset) continue;
      if (items.length === Math.min(limit, 50)) return { items, truncated: true, nextOffset: offset + items.length };
      items.push(item);
    }
    return { items, truncated: false, nextOffset: null };
  } catch { throw unavailable(); }
}

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { writeTextAtomic } from './files.js';
import { decodeSnapshot, encodeSnapshot } from './snapshot-codec.js';

const FORMAT = 'slot-agents/state-v1';
const MAX = 64 * 1024 * 1024;
const MAX_REFS = 4096;
const HEX = /^[a-f0-9]{64}$/;
const hash = text => createHash('sha256').update(text).digest('hex');
const checkpoint = revision => revision % 10 === 1;
const largeFields = new Set(['payload', 'inputs', 'output', 'result', 'definition', 'content', 'message']);
function check(ok) { if (!ok) throw new Error('Invalid or oversized state snapshot'); }
export const isStateEncoded = parsed => parsed?.format === FORMAT;
export function contentRefs(parsed) {
  if (!isStateEncoded(parsed)) return [];
  check(Array.isArray(parsed.refs) && parsed.refs.length <= MAX_REFS &&
    parsed.refs.every(item => typeof item === 'string' && HEX.test(item)));
  return [...parsed.refs];
}

function location(path, revision) {
  const dir = dirname(resolve(path));
  check(Number.isSafeInteger(revision) && revision >= 1 && basename(path) === `${revision}.json` &&
    basename(dirname(dir)) === 'module-state' && basename(dirname(dirname(dir))) === 'objects');
  return { dir, content: resolve(dir, '../../../content') };
}
async function directory(path, create = false) {
  if (create) await mkdir(path, { recursive: true, mode: 0o700 });
  check((await lstat(path)).isDirectory());
}
async function readParent(dir, revision) {
  await Promise.all([directory(dirname(dirname(dir))), directory(dirname(dir)), directory(dir)]);
  return read(join(dir, `${revision}.json`));
}
async function read(path) {
  const stat = await lstat(path);
  check(stat.isFile() && stat.size <= MAX);
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await file.stat();
    check(actual.isFile() && actual.ino === stat.ino && actual.dev === stat.dev && actual.size <= MAX);
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

// Only strings starting with @ are reserved, and every user @ string is escaped.
// References are never interpreted inside a content object.
function project(body) {
  const blobs = new Map();
  let expansion = 0;
  const text = JSON.stringify(body, (key, value) => {
    if ((typeof value === 'string' && value.length >= 1024) ||
        (value && typeof value === 'object' && largeFields.has(key))) {
      const raw = JSON.stringify(value);
      if (Buffer.byteLength(raw) >= 2048) {
        const digest = hash(raw);
        if (blobs.size < MAX_REFS || blobs.has(digest)) {
          expansion += Buffer.byteLength(raw) - 67; // JSON string containing @ and a SHA-256 hex digest
          blobs.set(digest, raw);
          return '@' + digest;
        }
      }
    }
    return typeof value === 'string' && value.startsWith('@') ? '@' + value : value;
  });
  return { text, blobs, expansion };
}
async function blobText(dir, digest) {
  const blob = await decodeSnapshot(await read(join(dir, digest + '.json')));
  check(blob?.format === 'slot-agents/content-v1');
  const raw = JSON.stringify(blob.value);
  check(typeof raw === 'string' && hash(raw) === digest);
  return raw;
}
// Metadata cache only accelerates writes. Reads always verify actual bytes.
const verified = new Map();
async function fingerprint(path) {
  const stat = await lstat(path, { bigint: true });
  check(stat.isFile() && stat.size <= MAX);
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}
async function ensureBlob(dir, digest, raw) {
  const path = join(dir, digest + '.json');
  let stamp;
  try { stamp = await fingerprint(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const data = await encodeSnapshot({ format: 'slot-agents/content-v1', value: JSON.parse(raw) });
    check(Buffer.byteLength(data) <= MAX);
    await writeTextAtomic(path, data);
    // First reuse verifies the published file before caching its fingerprint.
    return;
  }
  if (verified.get(path) === stamp) return;
  await blobText(dir, digest);
  if (verified.size >= MAX_REFS) verified.delete(verified.keys().next().value);
  verified.set(path, stamp);
}
async function persist(dir, blobs) {
  if (!blobs.size) return;
  await directory(dir, true);
  const entries = blobs.entries();
  async function worker() {
    for (const [digest, raw] of entries) await ensureBlob(dir, digest, raw);
  }
  // Wait for all publishers before releasing the caller's transaction lock.
  const results = await Promise.allSettled(Array.from({ length: Math.min(4, blobs.size) }, worker));
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

// A single string splice avoids object-path patches and prototype traversal.
// Offsets count UTF-16 units, including any split surrogate pairs.
function splice(before, after) {
  let start = 0, tail = 0;
  const limit = Math.min(before.length, after.length);
  while (start < limit && before[start] === after[start]) start++;
  while (tail < limit - start && before.at(-1 - tail) === after.at(-1 - tail)) tail++;
  return [start, tail, after.slice(start, after.length - tail)];
}
async function projection(dir, frame, revision) {
  const chain = [];
  for (;;) {
    check(isStateEncoded(frame) && frame.revision === revision && chain.length < 10);
    chain.push(frame);
    if (frame.base === null) break;
    check(!checkpoint(revision) && frame.base === revision - 1);
    frame = await readParent(dir, --revision);
  }
  let text = '';
  for (const item of chain.reverse()) {
    const patch = await decodeSnapshot(item.patch);
    check(Array.isArray(patch) && patch.length === 3);
    const [start, tail, data] = patch;
    check(Number.isSafeInteger(start) && start >= 0 && Number.isSafeInteger(tail) && tail >= 0 &&
      start + tail <= text.length && typeof data === 'string' && start + tail + data.length <= MAX);
    text = text.slice(0, start) + data + text.slice(text.length - tail);
    check(Buffer.byteLength(text) <= MAX && hash(text) === item.digest);
  }
  return text;
}

export async function encodeState(path, envelope, previous = null) {
  const { body, ...header } = envelope;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return encodeSnapshot(envelope);
  const { revision } = header;
  const { dir, content } = location(path, revision);
  const { text, blobs, expansion } = project(body);
  if (Buffer.byteLength(text) + expansion + Buffer.byteLength(JSON.stringify(header)) > MAX - 1024) return encodeSnapshot(envelope);
  let base = null, patch = [0, 0, text];
  if (text.length >= 128 && !checkpoint(revision) && (previous === true || (previous?.revision === revision - 1 && previous.id === header.id))) {
    let parent;
    try { parent = await readParent(dir, revision - 1); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (isStateEncoded(parent) && parent.header?.id === header.id && parent.header?.kind === header.kind &&
        (previous === true || parent.digest === hash(project(previous.body).text))) {
      const before = await projection(dir, parent, revision - 1);
      const delta = splice(before, text);
      if (delta[2].length + 32 < text.length) {
        patch = delta;
        base = revision - 1;
      }
    }
  }
  const frame = { format: FORMAT, revision, base, header, digest: hash(text), refs: [...blobs.keys()],
    patch: JSON.parse(await encodeSnapshot(patch)) };
  const encoded = JSON.stringify(frame);
  if (Buffer.byteLength(encoded) > MAX) return encodeSnapshot(envelope);
  await persist(content, blobs);
  return encoded;
}

export async function decodeState(path, parsed) {
  if (!isStateEncoded(parsed)) return decodeSnapshot(parsed);
  const { revision, header } = parsed;
  const { dir, content } = location(path, revision);
  check(header?.revision === revision && !Object.hasOwn(header, 'body'));
  const refs = contentRefs(parsed);
  const text = await projection(dir, parsed, revision);
  const blobs = new Map();
  let budget = MAX;
  if (refs.length) await directory(content);
  for (const digest of refs) {
    check(!blobs.has(digest));
    const raw = await blobText(content, digest);
    budget -= Buffer.byteLength(raw);
    check(budget >= 0);
    blobs.set(digest, raw);
  }
  const used = new Set();
  budget = MAX - Buffer.byteLength(text);
  const body = JSON.parse(text, (_, value) => {
    if (typeof value !== 'string' || !value.startsWith('@')) return value;
    if (value.startsWith('@@')) { budget++; return value.slice(1); }
    const digest = value.slice(1), raw = blobs.get(digest);
    check(raw !== undefined);
    used.add(digest);
    budget -= Buffer.byteLength(raw) - 67;
    check(budget >= 0);
    return JSON.parse(raw);
  });
  check(used.size === refs.length);
  return { ...header, body };
}

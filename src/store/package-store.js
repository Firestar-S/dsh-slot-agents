import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { canonical, clone, sameDigest, sha256 } from './canonical.js';
import { rawHash } from './crypto.js';
import { assertSafeRelativePath } from './path-guard.js';
import { safeSegment } from './files.js';
import { libraryRoot } from './library-paths.js';
import { acquireRootWriterLock } from './writer-lock.js';

export const PACKAGE_FORMAT = 'slot-agents/package';
export const PACKAGE_VERSION = 1;
export const PACKAGE_KINDS = Object.freeze({ modules: 'module', skills: 'skill', documents: 'document', tools: 'tool' });

export class PackageStoreError extends Error {
  constructor(message, { code = 'PACKAGE_INVALID', cause } = {}) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.code = code;
  }
}
export class PackageIntegrityError extends PackageStoreError {}
export class PackageNotFoundError extends PackageStoreError {
  constructor(message) { super(message, { code: 'PACKAGE_NOT_FOUND' }); }
}
export class LegacyPackageUnsupportedError extends PackageStoreError {
  constructor(path) { super(`Legacy package unsupported: '${path}'; explicit migration is required`, { code: 'PACKAGE_LEGACY_UNSUPPORTED' }); }
}

const HEX = /^[0-9a-f]{64}$/;
const REVISION = /^[1-9][0-9]*$/;
const writers = new Map();
const fail = (message) => { throw new PackageIntegrityError(message); };
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The reviewed/runtime definition stays inline. Only the immutable package
// splits it, so a merge patch never inherits an outdated copy as an attachment.
const DOCUMENT_ENTRY = 'document.md';
function encodeDefinition(kind, body, sources) {
  if (kind !== 'documents' || body.format !== 'slot-agents/document') return body;
  if (body.version !== 1 || typeof body.text !== 'string' || !body.text.isWellFormed() || Object.hasOwn(body, 'entry')) {
    throw new TypeError('Expected inline UTF-8 document definition');
  }
  for (const name of sources.keys()) {
    if (name.split('/')[0].toLowerCase() === DOCUMENT_ENTRY) throw new TypeError('Reserved document file document.md');
  }
  const { text, ...metadata } = body;
  sources.set(DOCUMENT_ENTRY, Buffer.from(text));
  return { ...metadata, version: 2, entry: DOCUMENT_ENTRY };
}

function decodeDocument(metadata, bytes) {
  if (metadata.format !== 'slot-agents/document' || metadata.entry !== DOCUMENT_ENTRY || !bytes || Object.hasOwn(metadata, 'text')) {
    fail('Invalid document v2: expected a single manifest-backed document.md body');
  }
  const { entry, ...body } = metadata;
  // Keep BOM, CRLF and trailing whitespace byte-for-byte on re-export.
  try { return { ...body, version: 1, text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) }; }
  catch (cause) { throw new PackageIntegrityError('Invalid UTF-8 in document.md', { cause }); }
}

function kindDirectory(kind) {
  if (!Object.hasOwn(PACKAGE_KINDS, kind)) throw new TypeError(`Unknown package kind '${kind}'`);
  return PACKAGE_KINDS[kind];
}
function revisionNumber(revision) {
  if (!Number.isSafeInteger(revision) || revision < 1) throw new TypeError('revision must be a positive safe integer');
  return revision;
}
function relativeFile(path) {
  try { return assertSafeRelativePath(path, 'file path'); }
  catch { throw new TypeError(`Invalid package-relative file path '${String(path)}'`); }
}
function fileMap(input = {}) {
  let entries;
  if (input instanceof Map && Object.getPrototypeOf(input) === Map.prototype) entries = [...Map.prototype.entries.call(input)];
  else {
    if (!object(input) || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new TypeError('files must be a path-to-string/Buffer map');
    const descriptors = Object.getOwnPropertyDescriptors(input);
    entries = Reflect.ownKeys(descriptors).map((key) => {
      const descriptor = descriptors[key];
      if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) throw new TypeError('files must contain data properties only');
      return [key, descriptor.value];
    });
  }
  const out = new Map();
  for (const [path, value] of entries) {
    relativeFile(path);
    if (['definition.json', 'manifest.json'].includes(path.split('/')[0])) throw new TypeError(`Reserved package file '${path}'`);
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) throw new TypeError(`File '${path}' must be a string or Buffer, not a source filename/object`);
    out.set(path, Buffer.from(value));
  }
  for (const name of out.keys()) {
    const parts = name.split('/');
    while (parts.length > 1) {
      parts.pop();
      if (out.has(parts.join('/'))) throw new TypeError(`Package file/directory collision at '${name}'`);
    }
  }
  return out;
}

async function state(path) {
  try { return await lstat(path); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// Check each component, not just the final filename: an intermediate symlink
// must never turn a package read or publication into an out-of-root operation.
// This is a cooperative filesystem store, not protection against hostile renames
// of ancestors between syscalls (which would require platform-specific openat).
async function directory(path, { create = false } = {}) {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    let info = await state(current);
    if (!info && create) {
      try { await mkdir(current); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      info = await state(current);
    }
    if (!info) return false;
    if (info.isSymbolicLink() || !info.isDirectory()) fail(`Not a real package directory: '${current}' (symlinks are forbidden)`);
  }
  return true;
}

async function readBytes(path) {
  await directory(dirname(path));
  const info = await state(path);
  if (!info || info.isSymbolicLink() || !info.isFile()) fail(`Missing or nonregular package file '${path}' (symlinks are forbidden)`);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) fail(`Package file changed while opening '${path}'`);
    return await handle.readFile();
  } finally { await handle.close(); }
}
async function readJson(path) {
  try { return JSON.parse((await readBytes(path)).toString('utf8')); }
  catch (error) {
    if (error instanceof PackageStoreError) throw error;
    throw new PackageIntegrityError(`Invalid package JSON '${path}': ${error.message}`, { cause: error });
  }
}
async function syncDirectory(path) {
  let handle;
  try { handle = await open(path, 'r'); await handle.sync(); }
  catch (error) { if (!['EINVAL', 'ENOTSUP', 'EISDIR', 'EPERM'].includes(error.code)) throw error; }
  finally { await handle?.close(); }
}
async function writeBytes(path, bytes) {
  await directory(dirname(path), { create: true });
  const handle = await open(path, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
}
async function inventoryFiles(root, prefix = '') {
  const out = [];
  await directory(join(root, prefix));
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    relativeFile(relative);
    if (entry.isDirectory()) out.push(...await inventoryFiles(root, relative));
    else if (entry.isFile()) out.push(relative);
    else fail(`Nonregular package source '${join(root, relative)}' (symlinks are forbidden)`);
  }
  return out.sort();
}
async function syncTree(root) {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.isDirectory()) await syncTree(join(root, entry.name));
  }
  await syncDirectory(root);
}
function withWriter(key, task) {
  const previous = writers.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const settled = run.then(() => {}, () => {});
  writers.set(key, settled);
  settled.then(() => { if (writers.get(key) === settled) writers.delete(key); });
  return run;
}
function errorRecord(error, context) {
  return { ...context, code: error.code ?? 'PACKAGE_INVALID', message: error.message };
}

/**
 * Immutable data-only package library. No domain parser, tool execution, source
 * filename loading, or implicit legacy adapters. Definitions are canonical JSON;
 * file hashes are SHA-256 of actual bytes; refs use the manifest payload digest.
 * A digest detects corruption, not an attacker able to replace an entire package.
 */
export class PackageStore {
  #root;

  constructor({ workspace, root } = {}) {
    if (typeof workspace !== 'string' || !workspace) throw new TypeError('workspace is required');
    if (root !== undefined && (typeof root !== 'string' || !root)) throw new TypeError('root must be a non-empty path');
    this.#root = resolve(root ?? libraryRoot(workspace));
  }

  get root() { return this.#root; }
  directory(kind) { return join(this.#root, kindDirectory(kind)); }
  #idDirectory(kind, id) { return join(this.directory(kind), safeSegment(id, 'package id')); }

  async #versions(kind, id) {
    const path = this.#idDirectory(kind, id);
    if (!await directory(path)) return { versions: [], errors: [] };
    const versions = [];
    const errors = [];
    const seen = new Set();
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === '.writer.lock' && entry.isFile()) continue;
      // Staged sibling directories are not published revisions. Preserve crash
      // leftovers for explicit operator cleanup rather than deleting live drafts.
      if (/^\.stage-\d+-[0-9a-f]{32}$/.test(entry.name) && entry.isDirectory()) continue;
      const legacy = entry.name.endsWith('.json');
      const name = legacy ? entry.name.slice(0, -5) : entry.name;
      const revision = Number(name);
      const context = { kind, id, path: join(path, entry.name), ...(REVISION.test(name) ? { revision } : {}) };
      if (!REVISION.test(name) || !Number.isSafeInteger(revision) || (legacy ? !entry.isFile() : !entry.isDirectory())) {
        errors.push(errorRecord(new PackageIntegrityError(`Invalid revision entry '${context.path}' (symlinks and non-native sources are forbidden)`), context));
        continue;
      }
      if (seen.has(revision)) errors.push(errorRecord(new PackageIntegrityError(`Duplicate revision identity '${id}@${revision}'`), context));
      seen.add(revision);
      versions.push({ revision, legacy, path: context.path });
    }
    return { versions: versions.sort((a, b) => a.revision - b.revision), errors };
  }

  async #read(kind, id, revision, attachments = null) {
    const packageRoot = join(this.#idDirectory(kind, id), String(revision));
    const legacyPath = `${packageRoot}.json`;
    const legacy = await state(legacyPath);
    if (!await directory(packageRoot)) {
      if (legacy) throw new LegacyPackageUnsupportedError(legacyPath);
      throw new PackageNotFoundError(`Unknown ${kind} package '${id}@${revision}'`);
    }
    if (legacy) fail(`Duplicate revision identity '${id}@${revision}'; legacy package unsupported: '${legacyPath}'`);
    const manifest = await readJson(join(packageRoot, 'manifest.json'));
    if (!object(manifest) || manifest.format !== PACKAGE_FORMAT || manifest.version !== PACKAGE_VERSION ||
        manifest.kind !== kind || manifest.id !== id || manifest.revision !== revision || manifest.definition !== 'definition.json' ||
        !Number.isSafeInteger(manifest.createdAt) || manifest.createdAt < 0 || !object(manifest.files) || !HEX.test(manifest.digest ?? '')) {
      fail(`Malformed or mismatched package manifest '${packageRoot}'`);
    }
    const { digest, ...payload } = manifest;
    if (!sameDigest(digest, sha256(payload))) fail(`Package manifest digest mismatch '${packageRoot}'`);
    const names = Object.keys(manifest.files).sort();
    if (!Object.hasOwn(manifest.files, 'definition.json') || names.includes('manifest.json')) fail(`Manifest must hash definition.json, not itself: '${packageRoot}'`);
    for (const path of names) {
      relativeFile(path);
      if (!HEX.test(manifest.files[path])) fail(`Invalid file digest '${path}'`);
    }
    const actual = await inventoryFiles(packageRoot);
    if (canonical(actual) !== canonical([...names, 'manifest.json'].sort())) fail(`Package file inventory mismatch '${packageRoot}'`);
    let body, markdown;
    for (const path of names) {
      const bytes = await readBytes(join(packageRoot, path));
      if (!sameDigest(rawHash(bytes), manifest.files[path])) fail(`Package file SHA-256 mismatch '${path}' in '${packageRoot}'`);
      if (kind === 'documents' && path === DOCUMENT_ENTRY) markdown = bytes;
      if (attachments && path !== manifest.definition) attachments.set(path, bytes);
      if (path === manifest.definition) {
        try { body = JSON.parse(bytes.toString('utf8')); }
        catch (error) { throw new PackageIntegrityError(`Invalid definition JSON '${packageRoot}'`, { cause: error }); }
      }
    }
    // canonical validates data-only JSON independently of any asset-type parser.
    canonical(body);
    if (!object(body) || body.id !== id) fail(`Package definition identity mismatch '${packageRoot}'`);
    if (kind === 'documents' && body.version === 2) {
      body = decodeDocument(body, markdown);
      attachments?.delete(DOCUMENT_ENTRY);
    }
    if (kind === 'tools' && (body.entry === 'definition.json' || !Object.hasOwn(manifest.files, body.entry))) fail(`Missing tool entry in '${packageRoot}'`);
    return { entry: { id, revision, hash: digest, body, packageRoot, createdAt: manifest.createdAt }, files: manifest.files };
  }

  async get(kind, id, revision, { withAttachments = false } = {}) {
    kindDirectory(kind);
    safeSegment(id, 'package id');
    revisionNumber(revision);
    const attachments = withAttachments ? new Map() : null;
    const { entry } = await this.#read(kind, id, revision, attachments);
    return attachments ? { ...entry, attachments } : entry;
  }

  async latest(kind, id) {
    const { versions, errors } = await this.#versions(kind, id);
    if (errors.length) throw new PackageIntegrityError(errors[0].message);
    const newest = versions.at(-1);
    if (!newest) throw new PackageNotFoundError(`Unknown ${kind} package '${id}'`);
    if (newest.legacy) throw new LegacyPackageUnsupportedError(newest.path);
    // Select from observed revision identities BEFORE validation; never fall back
    // to an older valid package when the newest publication is corrupt.
    return this.get(kind, id, newest.revision);
  }

  async put(kind, input, { files, expectedHead } = {}) {
    kindDirectory(kind);
    const body = clone(input);
    if (!object(body)) throw new TypeError('package definition must be a data-only JSON object');
    const idDirectory = this.#idDirectory(kind, body.id);
    const sources = fileMap(files);
    if (kind === 'tools' && !sources.has(body.entry)) throw new TypeError('Missing tool entry in package files');
    const definition = encodeDefinition(kind, body, sources);
    sources.set('definition.json', Buffer.from(`${canonical(definition)}\n`));
    const hashes = Object.fromEntries([...sources].sort(([a], [b]) => a.localeCompare(b)).map(([path, bytes]) => [path, rawHash(bytes)]));

    return withWriter(idDirectory, async () => {
      await directory(idDirectory, { create: true });
      // Existing lock is fail-closed across processes, never expired/reaped. The
      // in-process queue is shared by all PackageStore instances for this id.
      const lock = await acquireRootWriterLock(idDirectory);
      try {
        const { versions, errors } = await this.#versions(kind, body.id);
        if (errors.length) throw new PackageIntegrityError(errors[0].message);
        let duplicate, head = null;
        for (const version of versions) {
          if (version.legacy) throw new LegacyPackageUnsupportedError(version.path);
          const existing = await this.#read(kind, body.id, version.revision);
          // Do not compare package digests: revision and publication time are
          // metadata, not content. Identical definition + raw files reuse a ref.
          head = existing.entry.hash;
          if (canonical(existing.files) === canonical(hashes)) duplicate ??= existing.entry;
        }
        // Check the workspace head under the same writer lock as publication.
        if (expectedHead !== undefined && expectedHead !== head) throw new Error('Asset head changed; derive a new draft against the current version');
        if (duplicate) return duplicate;
        const revision = revisionNumber((versions.at(-1)?.revision ?? 0) + 1);
        const createdAt = Date.now();
        const payload = { format: PACKAGE_FORMAT, version: PACKAGE_VERSION, kind, id: body.id, revision, definition: 'definition.json', files: hashes, createdAt };
        const manifest = { ...payload, digest: sha256(payload) };
        // Keep staging on the destination directory's filesystem, including
        // stores where an individual id is a mountpoint. It has a reserved,
        // non-revision name, so readers never treat it as a published package.
        const stagingRoot = idDirectory;
        const stage = join(stagingRoot, `.stage-${process.pid}-${randomBytes(16).toString('hex')}`);
        const target = join(idDirectory, String(revision));
        // Exact absolute source/destination validation also guards cleanup.
        const assertPaths = () => {
          if (!isAbsolute(stage) || dirname(stage) !== stagingRoot || !/^\.stage-\d+-[0-9a-f]{32}$/.test(basename(stage)) ||
              dirname(target) !== idDirectory || basename(target) !== String(revision)) fail('Invalid package publication paths');
        };
        assertPaths();
        await mkdir(stage, { mode: 0o700 });
        try {
          for (const [path, bytes] of sources) await writeBytes(join(stage, path), bytes);
          await writeBytes(join(stage, 'manifest.json'), Buffer.from(`${canonical(manifest)}\n`));
          await syncTree(stage);
          lock.assertOwned();
          if (await state(target)) fail(`Revision already exists; refusing to overwrite '${target}'`);
          assertPaths();
          // Cooperative writers hold the exclusive id lock; same-parent
          // publication is one atomic directory rename.
          await rename(stage, target);
          await syncDirectory(idDirectory);
        } finally {
          assertPaths();
          await rm(stage, { recursive: true, force: true });
        }
        return { id: body.id, revision, hash: manifest.digest, body, packageRoot: target, createdAt };
      } finally { lock.release(); }
    });
  }

  /** Move one exact revision into library/.trash; never hard-deletes bytes. */
  async quarantine(kind, id, revision, hash, { reason = '', approvedBy = '', deletedAt = Date.now() } = {}) {
    kindDirectory(kind);
    const rev = revisionNumber(revision);
    const idDirectory = this.#idDirectory(kind, id);
    return withWriter(idDirectory, async () => {
      const lock = await acquireRootWriterLock(idDirectory);
      try {
        const { entry } = await this.#read(kind, id, rev);
        if (entry.hash !== hash) throw new PackageIntegrityError(`Quarantine hash mismatch for '${kind}/${id}@${rev}'`);
        const target = join(idDirectory, String(rev));
        const trashRoot = join(this.#root, '.trash');
        const trashId = join(trashRoot, kindDirectory(kind), safeSegment(id, 'package id'));
        await directory(trashRoot, { create: true });
        await directory(trashId, { create: true });
        let destination = join(trashId, String(rev));
        if (await state(destination)) destination = join(trashId, `${rev}-${deletedAt}`);
        if (await state(destination)) throw new PackageIntegrityError(`Trash destination already exists '${destination}'`);
        try { await rename(target, destination); }
        catch (error) {
          if (error.code !== 'EXDEV') throw error;
          // The id directory can be a mountpoint; copy only after the exact
          // inventory above has been verified, then remove the source.
          try {
            await cp(target, destination, { recursive: true, force: false, errorOnExist: true, verbatimSymlinks: true });
            await rm(target, { recursive: true, force: false });
          } catch (copyError) {
            await rm(destination, { recursive: true, force: true }).catch(() => {});
            throw copyError;
          }
        }
        await syncDirectory(idDirectory);
        await syncDirectory(trashId);
        const meta = { format: 'slot-agents/trash', version: 1, kind, category: kindDirectory(kind), id, revision: rev, hash, deletedAt,
          reason: typeof reason === 'string' ? reason.slice(0, 2000) : '', approvedBy: typeof approvedBy === 'string' ? approvedBy : '',
          originalPath: target, trashPath: destination };
        await writeBytes(join(trashId, `${basename(destination)}.json`), Buffer.from(`${JSON.stringify(meta, null, 2)}\n`));
        await syncDirectory(trashId);
        return meta;
      } finally { lock.release(); }
    });
  }

  async list(kind) {
    const path = this.directory(kind);
    const entries = [];
    const errors = [];
    let scanned = 0;
    let exists = false;
    try {
      exists = await directory(path);
      if (exists) {
        for (const idEntry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
          const idPath = join(path, idEntry.name);
          let id;
          try {
            if (!idEntry.isDirectory()) fail(`Invalid package id directory '${idPath}' (symlinks and source files are forbidden)`);
            id = idEntry.name.startsWith('~b64~') ? Buffer.from(idEntry.name.slice(5), 'base64url').toString('utf8') : idEntry.name;
            if (safeSegment(id, 'package id') !== idEntry.name) fail(`Noncanonical package id directory '${idPath}'`);
            const inventory = await this.#versions(kind, id);
            errors.push(...inventory.errors);
            scanned += inventory.versions.length + inventory.errors.length;
            for (const version of inventory.versions) {
              try {
                if (version.legacy) throw new LegacyPackageUnsupportedError(version.path);
                entries.push(await this.get(kind, id, version.revision));
              } catch (error) { errors.push(errorRecord(error, { kind, id, revision: version.revision, path: version.path })); }
            }
          } catch (error) { scanned++; errors.push(errorRecord(error, { kind, ...(id === undefined ? {} : { id }), path: idPath })); }
        }
      }
    } catch (error) { errors.push(errorRecord(error, { kind, path })); }
    entries.sort((a, b) => a.id.localeCompare(b.id) || a.revision - b.revision);
    return { entries, errors, coverage: { complete: errors.length === 0, exists, scanned, valid: entries.length, invalid: errors.length } };
  }
}

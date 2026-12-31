import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PackageStore, PACKAGE_FORMAT, PACKAGE_KINDS, LegacyPackageUnsupportedError } from '../../src/store/package-store.js';
import { canonical, sha256 } from '../../src/store/canonical.js';
import { safeSegment } from '../../src/store/files.js';
import { acquireRootWriterLock } from '../../src/store/writer-lock.js';
import { canCreateFileSymlinks, directoryLinkType } from '../support/platform-fs.js';

const rawHash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const definition = (id = 'sample', extra = {}) => ({ format: 'slot-agents/module', version: 1, id, title: 'Sample', ...extra });
async function fixture(t, options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'slot-package-test-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'slot-package-test-')), true);
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return { workspace, store: new PackageStore({ workspace, ...options }) };
}
async function manifestOf(entry) { return JSON.parse(await readFile(join(entry.packageRoot, 'manifest.json'), 'utf8')); }
async function replaceManifest(entry, change, { rehash = true } = {}) {
  const manifest = await manifestOf(entry);
  change(manifest);
  if (rehash) {
    const { digest, ...payload } = manifest;
    manifest.digest = sha256(payload);
  }
  await writeFile(join(entry.packageRoot, 'manifest.json'), canonical(manifest));
}

for (const [kind, category] of Object.entries(PACKAGE_KINDS)) {
  test(`${kind}: native manifest, raw bytes, package refs and retrieval`, async (t) => {
    const { workspace, store } = await fixture(t);
    const body = definition('with/path', { format: `slot-agents/${category}`, tools: { arbitrary: { entry: 'code/tool.mjs' } } });
    if (kind === 'tools') body.entry = 'code/tool.mjs';
    if (kind === 'documents') body.text = '# Sample 文档\n';
    const binary = Buffer.from([0, 255, 128, 10]);
    const entry = await store.put(kind, body, { files: { 'code/tool.mjs': 'throw new Error("must never run");\n', 'data/raw.bin': binary } });
    assert.equal(entry.revision, 1);
    assert.equal(entry.packageRoot, join(workspace, 'library', category, safeSegment(body.id), '1'));
    assert.deepEqual(entry.body, body);
    assert.equal(Number.isSafeInteger(entry.createdAt), true);
    const manifest = await manifestOf(entry);
    assert.equal(manifest.format, PACKAGE_FORMAT);
    assert.equal(manifest.version, 1);
    assert.equal(manifest.kind, kind);
    assert.equal(manifest.definition, 'definition.json');
    assert.equal(manifest.files['data/raw.bin'], rawHash(binary));
    if (kind === 'documents') assert.equal(manifest.files['document.md'], rawHash(Buffer.from(body.text)));
    assert.equal(manifest.files['definition.json'], rawHash(await readFile(join(entry.packageRoot, 'definition.json'))));
    assert.equal(Object.hasOwn(manifest.files, 'manifest.json'), false);
    const { digest, ...payload } = manifest;
    assert.equal(entry.hash, digest);
    assert.equal(digest, sha256(payload));
    assert.deepEqual(await store.get(kind, body.id, 1), entry);
    assert.deepEqual(await store.latest(kind, body.id), entry);
    assert.deepEqual((await store.list(kind)).entries, [entry]);
  });
}

test('default/explicit roots and read-only inspection of absent library', async (t) => {
  const { workspace, store } = await fixture(t);
  assert.equal(store.root, join(workspace, 'library'));
  assert.deepEqual(await store.list('modules'), { entries: [], errors: [], coverage: { complete: true, exists: false, scanned: 0, valid: 0, invalid: 0 } });
  assert.deepEqual(await readdir(workspace), []);
  const custom = new PackageStore({ workspace, root: join(workspace, 'custom') });
  assert.equal((await custom.put('modules', definition())).packageRoot.startsWith(join(workspace, 'custom/module')), true);
  await assert.rejects(store.get('modules', 'sample', 1), { code: 'PACKAGE_NOT_FOUND' });
});

test('deduplication ignores publication metadata, includes raw files, and detaches bodies', async (t) => {
  const { workspace, store } = await fixture(t);
  const input = definition();
  const files = { 'a.txt': Buffer.from('hello') };
  const first = await store.put('modules', input, { files });
  input.title = 'mutated caller';
  files['a.txt'][0] = 0;
  first.body.title = 'mutated result';
  const intact = await store.get('modules', 'sample', 1);
  assert.equal(intact.body.title, 'Sample');
  const manifestBytes = await readFile(join(first.packageRoot, 'manifest.json'));
  assert.equal((await store.put('modules', definition('sample', { title: 'changed' }), { files: { 'a.txt': 'hello' } })).revision, 2);
  assert.deepEqual(await store.put('modules', definition(), { files: new Map([['a.txt', 'hello']]) }), intact);
  assert.equal((await store.put('modules', definition(), { files: { 'a.txt': 'HELLO' } })).revision, 3);
  assert.deepEqual(await readFile(join(first.packageRoot, 'manifest.json')), manifestBytes);
  assert.deepEqual(await new PackageStore({ workspace }).put('modules', definition(), { files: { 'a.txt': 'hello' } }), intact);
});

test('concurrent writers across instances serialize without overwriting', async (t) => {
  const { workspace, store } = await fixture(t);
  const stores = [store, new PackageStore({ workspace })];
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => stores[i % 2].put('modules', definition('concurrent', { title: `v${i}` }))));
  assert.deepEqual(results.map((entry) => entry.revision).sort((a, b) => a - b), Array.from({ length: 12 }, (_, i) => i + 1));
  const duplicates = await Promise.all(stores.map((instance) => instance.put('modules', definition('concurrent', { title: 'v0' }))));
  assert.equal(duplicates[0].revision, results[0].revision);
  assert.equal(duplicates[1].revision, results[0].revision);
  const list = await store.list('modules');
  assert.equal(list.errors.length, 0);
  assert.equal(list.entries.length, 12);
});

test('cross-process lock contention fails closed, never reaps, and recovers after release', async (t) => {
  const { workspace, store } = await fixture(t);
  const lock = await acquireRootWriterLock(join(workspace, 'library/module/locked'));
  try {
    const moduleUrl = pathToFileURL(resolve('src/store/package-store.js')).href;
    const script = `import { PackageStore } from ${JSON.stringify(moduleUrl)}; try { await new PackageStore({workspace:${JSON.stringify(workspace)}}).put('modules',{id:'locked'}); process.exitCode=2; } catch(error) { if(error.code !== 'SLOT_STORE_LOCKED') { console.error(error); process.exitCode=3; } }`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    assert.equal(code, 0, stderr);
    lock.assertOwned();
    await assert.rejects(store.put('modules', definition('locked')), { code: 'SLOT_STORE_LOCKED' });
  } finally { lock.release(); }
  assert.equal((await store.put('modules', definition('locked'))).revision, 1);
});

test('rejects non-data JSON without evaluating accessors or executing source', async (t) => {
  const { store } = await fixture(t);
  let accessed = false;
  const accessor = { id: 'bad', get title() { accessed = true; return 'bad'; } };
  const cycle = { id: 'bad' }; cycle.self = cycle;
  for (const input of [accessor, cycle, { id: 'bad', n: NaN }, { id: 'bad', n: Infinity }, { id: 'bad', fn() {} }, { id: 'bad', value: undefined }, { id: 'bad', date: new Date() }, { id: 'bad', values: [, 1] }, { id: 'bad', [Symbol('x')]: 1 }, Object.create({ id: 'bad' }), null, [], 'text']) {
    await assert.rejects(store.put('modules', input));
  }
  assert.equal(accessed, false);
  for (const kind of ['workflows', 'module', '__proto__', 'unknown']) await assert.rejects(store.put(kind, definition()));
  for (const id of ['', '.', '..']) await assert.rejects(store.put('modules', definition(id)));
  assert.equal((await store.put('modules', definition('recovered'), { files: { 'danger.mjs': 'process.exit(99)' } })).revision, 1);
});

test('rejects traversal, reserved names, collisions, source objects and file-map getters', async (t) => {
  const { store } = await fixture(t);
  for (const path of ['../escape', '/absolute', './a', 'a/../b', 'a//b', 'a/', 'a\\b', 'C:/x', 'nul\0x', 'line\nx', 'definition.json', 'manifest.json', 'manifest.json/child', 'definition.json/child']) {
    await assert.rejects(store.put('skills', definition(), { files: new Map([[path, 'x']]) }));
  }
  for (const value of [{ source: '/etc/passwd' }, new URL('file:///etc/passwd'), 10, null, new Uint8Array([1])]) {
    await assert.rejects(store.put('skills', definition(), { files: { 'a.txt': value } }));
  }
  await assert.rejects(store.put('skills', definition(), { files: { a: 'x', 'a.txt': 'x', 'a/nested': 'x' } }), /collision/);
  let accessed = false;
  await assert.rejects(store.put('skills', definition(), { files: { get bad() { accessed = true; return 'x'; } } }));
  assert.equal(accessed, false);
  const entry = await store.put('skills', definition(), { files: { 'text.txt': '/etc/passwd' } });
  assert.equal(await readFile(join(entry.packageRoot, 'text.txt'), 'utf8'), '/etc/passwd');
});

for (const damage of ['definition', 'additional', 'missing', 'extra', 'digest', 'identity', 'self-hash', 'manifest-traversal', 'symlink-file', 'symlink-directory']) {
  test(`all-file integrity and fail-closed latest: ${damage}`, async (t) => {
    if (damage === 'symlink-file' && !(await canCreateFileSymlinks())) {
      t.skip('file symlinks cannot be created without Windows Developer Mode or SeCreateSymbolicLinkPrivilege');
      return;
    }
    const { workspace, store } = await fixture(t);
    const files = { 'nested/a.txt': 'one', 'nested/b.txt': 'two' };
    const first = await store.put('modules', definition('broken'), { files });
    const newest = await store.put('modules', definition('broken', { title: 'newest' }), { files });
    if (damage === 'definition') await writeFile(join(newest.packageRoot, 'definition.json'), canonical(definition('broken', { title: 'tamper' })));
    if (damage === 'additional') await writeFile(join(newest.packageRoot, 'nested/b.txt'), 'tamper');
    if (damage === 'missing') {
      const target = join(newest.packageRoot, 'nested/b.txt');
      assert.equal(target, join(workspace, 'library/module/broken/2/nested/b.txt'));
      await rm(target);
    }
    if (damage === 'extra') await writeFile(join(newest.packageRoot, 'unlisted.txt'), 'extra');
    if (damage === 'digest') await replaceManifest(newest, (m) => { m.createdAt++; }, { rehash: false });
    if (damage === 'identity') await replaceManifest(newest, (m) => { m.revision = 99; });
    if (damage === 'self-hash') await replaceManifest(newest, (m) => { m.files['manifest.json'] = '0'.repeat(64); });
    if (damage === 'manifest-traversal') await replaceManifest(newest, (m) => { m.files['../secret'] = '0'.repeat(64); });
    if (damage === 'symlink-file') {
      const source = join(newest.packageRoot, 'nested/b.txt');
      const outside = join(workspace, 'outside.txt');
      assert.equal(source, join(workspace, 'library/module/broken/2/nested/b.txt'));
      await writeFile(outside, await readFile(source));
      await rm(source);
      await symlink(outside, source);
    }
    if (damage === 'symlink-directory') {
      const source = join(newest.packageRoot, 'nested');
      const outside = join(workspace, 'outside-dir');
      assert.equal(source, join(workspace, 'library/module/broken/2/nested'));
      await mkdir(outside);
      await writeFile(join(outside, 'a.txt'), 'one');
      await writeFile(join(outside, 'b.txt'), 'two');
      await rm(source, { recursive: true });
      await symlink(outside, source, directoryLinkType);
    }
    await assert.rejects(store.get('modules', 'broken', 2));
    await assert.rejects(store.latest('modules', 'broken'));
    await assert.rejects(store.put('modules', definition('broken', { title: 'next' })));
    assert.deepEqual(await store.get('modules', 'broken', 1), first);
    const list = await store.list('modules');
    assert.deepEqual(list.entries, [first]);
    assert.equal(list.errors.length, 1);
    assert.equal(list.errors[0].revision, 2);
    assert.deepEqual(list.coverage, { complete: false, exists: true, scanned: 2, valid: 1, invalid: 1 });
  });
}

test('legacy JSON is unsupported, including native/legacy duplicate identities', async (t) => {
  const { workspace, store } = await fixture(t);
  const native = await store.put('modules', definition());
  const root = join(workspace, 'library/module/sample');
  await writeFile(join(root, '2.json'), JSON.stringify({ id: 'sample', revision: 2, body: definition() }));
  await assert.rejects(store.get('modules', 'sample', 2), LegacyPackageUnsupportedError);
  await assert.rejects(store.latest('modules', 'sample'), LegacyPackageUnsupportedError);
  await assert.rejects(store.put('modules', definition()), LegacyPackageUnsupportedError);
  let listed = await store.list('modules');
  assert.deepEqual(listed.entries, [native]);
  assert.equal(listed.errors[0].code, 'PACKAGE_LEGACY_UNSUPPORTED');
  await writeFile(join(root, '1.json'), '{}');
  await assert.rejects(store.get('modules', 'sample', 1), /Duplicate revision identity/);
  await assert.rejects(store.latest('modules', 'sample'), /Duplicate revision identity/);
  listed = await store.list('modules');
  assert.equal(listed.entries.length, 0);
  assert.equal(listed.errors.some((error) => /Duplicate revision/.test(error.message)), true);
});

test('list isolates malformed id/revision entries and preserves valid siblings with coverage', async (t) => {
  const { workspace, store } = await fixture(t);
  const good = await store.put('modules', definition('good'));
  const category = join(workspace, 'library/module');
  await mkdir(join(category, 'bad/2'), { recursive: true });
  await writeFile(join(category, 'bad/2/manifest.json'), 'invalid json');
  await mkdir(join(category, 'bad/01'));
  await mkdir(join(category, '~b64~garbage'));
  await writeFile(join(category, 'unexpected.mjs'), 'throw new Error("never executed")');
  const listed = await store.list('modules');
  assert.deepEqual(listed.entries, [good]);
  assert.equal(listed.errors.length, 4);
  assert.equal(listed.coverage.complete, false);
  assert.equal(listed.coverage.exists, true);
  await assert.rejects(store.latest('modules', 'bad'));
});

test('rejects symlink roots, ids and revisions without writing outside root', async (t) => {
  const { workspace, store } = await fixture(t);
  const outside = join(workspace, 'outside');
  await mkdir(outside);
  await mkdir(join(workspace, 'library/module'), { recursive: true });
  await symlink(outside, join(workspace, 'library/module/linked'), directoryLinkType);
  await assert.rejects(store.put('modules', definition('linked')), /symlinks/);
  await assert.rejects(store.get('modules', 'linked', 1), /symlinks/);
  assert.deepEqual(await readdir(outside), []);
  const native = await store.put('modules', definition('native'));
  await symlink(native.packageRoot, join(workspace, 'library/module/native/2'), directoryLinkType);
  await assert.rejects(store.get('modules', 'native', 2), /symlinks/);
  await assert.rejects(store.latest('modules', 'native'));
  const linkedRoot = join(workspace, 'linked-root');
  await symlink(join(workspace, 'library'), linkedRoot, directoryLinkType);
  const linked = new PackageStore({ workspace, root: linkedRoot });
  await assert.rejects(linked.put('modules', definition('escape')), /symlinks/);
  const list = await linked.list('modules');
  assert.equal(list.errors.length, 1);
  assert.equal(list.coverage.complete, false);
});

test('staging siblings are unpublished, crash drafts survive, and successful stages are cleaned', async (t) => {
  const { workspace, store } = await fixture(t);
  const staging = join(workspace, 'library/module/sample');
  const interrupted = '.stage-123-0123456789abcdef0123456789abcdef';
  await mkdir(join(staging, interrupted), { recursive: true });
  await writeFile(join(staging, interrupted, 'definition.json'), '{}');
  const entry = await store.put('modules', definition(), { files: { 'nested/deep/file.txt': 'complete' } });
  assert.deepEqual((await readdir(staging)).sort(), [interrupted, '1']);
  assert.deepEqual((await store.list('modules')).entries, [entry]);
  for (const revision of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(store.get('modules', 'sample', revision), /revision/);
});

test('quarantine moves one exact revision to .trash and preserves metadata', async (t) => {
  const { workspace, store } = await fixture(t);
  const entry = await store.put('modules', definition('quarantine-me'), { files: { 'notes.txt': 'keep' } });
  await assert.rejects(store.quarantine('modules', 'quarantine-me', entry.revision, 'f'.repeat(64)), /hash mismatch/);
  assert.equal((await store.get('modules', 'quarantine-me', entry.revision)).hash, entry.hash);
  const meta = await store.quarantine('modules', 'quarantine-me', entry.revision, entry.hash, { reason: 'duplicate', approvedBy: 'user:root' });
  await assert.rejects(store.get('modules', 'quarantine-me', entry.revision), /Unknown modules package|not found/i);
  const trashRoot = join(workspace, 'library', '.trash', 'module', 'quarantine-me');
  assert.equal(meta.trashPath, join(trashRoot, String(entry.revision)));
  assert.deepEqual(JSON.parse(await readFile(join(trashRoot, `${entry.revision}.json`), 'utf8')), { ...meta });
  assert.equal(await readFile(join(meta.trashPath, 'notes.txt'), 'utf8'), 'keep');
});

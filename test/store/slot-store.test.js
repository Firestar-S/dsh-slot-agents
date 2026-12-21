import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SlotStore, SlotStoreError, SlotStoreIntegrityError, SlotStoreNotInitializedError } from '../../src/store/slot-store.js';
import { hmac, canonical } from '../../src/store/canonical.js';
import { directoryLinkType } from '../support/platform-fs.js';

const KEY = 'slot-agents-test-key-0123456789abcdef';

class MemoryAnchor {
  constructor() { this.values = new Map(); }
  async read(rootId) { const value = this.values.get(rootId); return value ? structuredClone(value) : null; }
  async write(rootId, value) { this.values.set(rootId, structuredClone(value)); }
}

async function workspace() {
  return mkdtemp(join(tmpdir(), 'slot-store-'));
}

async function open(ws, anchor, rootId = 'root-a') {
  return SlotStore.open({ workspace: ws, rootId, key: KEY, anchor });
}

async function initialize(ws, anchor, rootId = 'root-a', root = {}) {
  return SlotStore.initialize({ workspace: ws, rootId, key: KEY, anchor, root });
}

test('lazy module reads pin signed hashes and reject corruption on use, rollback and deep verification', async t => {
  const ws = await workspace(), anchor = new MemoryAnchor();
  const options = { workspace: ws, rootId: 'root-a', key: KEY, anchor };
  const store = await initialize(ws, anchor);
  assert.equal(await SlotStore.needsRecovery(options), true);
  await store.transaction(tx => tx.put('module-state', 'root-a', { old: true }));
  await store.transaction(tx => {
    tx.put('module-history', 'pack', { data: 'large'.repeat(2000) });
    tx.put('module-state', 'root-a', { current: true });
  }, { needsRecovery: false });
  const versions = store.list('module-state', 'root-a');
  await store.close();
  assert.equal(await SlotStore.needsRecovery(options), false);
  const objects = join(ws, 'library/task-record/root-a/objects');
  const old = join(objects, 'module-state/root-a/1.json');
  const pack = join(objects, 'module-history/pack/1.json');
  const original = await readFile(old);
  await writeFile(old, '{}');
  await writeFile(pack, '{}');
  const restored = await open(ws, anchor);
  t.after(() => restored.close());
  assert.deepEqual(restored.list('module-state', 'root-a'), versions);
  assert.deepEqual(await restored.active('module-state', 'root-a'), { current: true });
  await assert.rejects(restored.verify({ deep: true }), SlotStoreIntegrityError);
  await assert.rejects(restored.active('module-history', 'pack'), SlotStoreIntegrityError);
  await assert.rejects(restored.activate('module-state', 'root-a', 1), SlotStoreIntegrityError);
  await writeFile(old, original);
  await restored.activate('module-state', 'root-a', 1);
  assert.deepEqual(await restored.active('module-state', 'root-a'), { old: true });
  assert.equal(await SlotStore.needsRecovery(options), true);
});

test('maintenance migrates legacy envelopes without advancing the anchor; cleanup preserves every revision', async t => {
  const ws = await workspace(), anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const root = join(ws, 'library/task-record/root-a');
  const { decodeState } = await import('../../src/store/state-codec.js');
  const body = { deliveries: [{ payload: { text: '内容'.repeat(5000) } }], interactions: [] };
  for (let i = 1; i <= 3; i++) {
    await store.transaction(tx => tx.put('module-state', 'root-a', { ...body, i }));
    const path = join(root, `objects/module-state/root-a/${i}.json`);
    const original = await decodeState(path, JSON.parse(await readFile(path, 'utf8')));
    await writeFile(path, JSON.stringify(original));
  }
  const snapshot = store.snapshot();
  const before = await store.storageMaintenance();
  const after = await store.storageMaintenance('migrate');
  assert.equal(after.revisions, 3);
  assert.ok(after.contentBytes > 0 && after.bytes < before.bytes);
  assert.deepEqual(await store.storageMaintenance('migrate'), after);
  assert.deepEqual(store.snapshot(), snapshot);
  const unused = join(root, 'content', `${'0'.repeat(64)}.json`);
  await writeFile(unused, '{}');
  assert.equal((await store.storageMaintenance()).unusedFiles, 1);
  assert.deepEqual(await store.storageMaintenance('clean'), after);
  await assert.rejects(readFile(unused), { code: 'ENOENT' });
  await store.close();
  const restored = await open(ws, anchor);
  t.after(() => restored.close());
  for (let i = 1; i <= 3; i++) assert.deepEqual(await restored.get('module-state', 'root-a', i), { ...body, i });
  await restored.storageMaintenance('verify');
});

async function allFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await allFiles(path));
    else out.push(path.replaceAll('\\', '/'));
  }
  return out;
}

test('initialize creates a generation-1 manifest and reopens from the anchor', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor, 'root-a', { flow: { id: 'f' } });
  assert.deepEqual(store.snapshot(), { rootId: 'root-a', generation: 1, head: store.snapshot().head, active: {} });
  assert.equal(store.root().flow.id, 'f');
  store.close();
  const reopened = await open(ws, anchor);
  assert.equal(reopened.snapshot().generation, 1);
  assert.deepEqual(reopened.snapshot().active, {});
  reopened.close();
});

test('a transaction appends an immutable version and advances the manifest', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const ref = await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'read', constraints: [], acceptance: ['done'] }));
  assert.equal(ref.revision, 1);
  assert.deepEqual(store.activeRef('task', 'task-1'), { revision: 1, hash: ref.hash });
  assert.deepEqual(store.list('task', 'task-1'), [{ revision: 1, hash: ref.hash }]);
  assert.deepEqual(await store.active('task', 'task-1'), { objective: 'read', constraints: [], acceptance: ['done'] });
  assert.equal(store.snapshot().generation, 2);
  store.close();
  const reopened = await open(ws, anchor);
  assert.deepEqual(await reopened.active('task', 'task-1'), { objective: 'read', constraints: [], acceptance: ['done'] });
  reopened.close();
});

test('identical content reuses its revision and does not invalidate a signature', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const first = await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'same' }));
  const second = await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'same' }));
  assert.deepEqual(second, first);
  assert.equal(store.list('task', 'task-1').length, 1);
  const third = await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'changed' }));
  assert.equal(third.revision, 2);
  assert.equal(store.list('task', 'task-1').length, 2);
  store.close();
});

test('a thrown transaction writes no visible state', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const before = store.snapshot();
  await assert.rejects(store.transaction((tx) => {
    tx.put('task', 'task-1', { objective: 'half' });
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(store.snapshot(), before);
  assert.deepEqual(anchor.values.get('root-a'), { generation: 1, head: before.head });
  store.close();
  const reopened = await open(ws, anchor);
  assert.equal(reopened.snapshot().generation, 1);
  assert.equal(reopened.activeRef('task', 'task-1'), undefined);
  reopened.close();
});

test('activation moves a pointer without rewriting content', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const one = await store.transaction((tx) => tx.put('task', 'task-1', { revision: 1 }));
  const two = await store.transaction((tx) => tx.put('task', 'task-1', { revision: 2 }));
  assert.equal(store.activeRef('task', 'task-1').revision, two.revision);
  await store.activate('task', 'task-1', one.revision);
  assert.equal(store.activeRef('task', 'task-1').revision, one.revision);
  assert.deepEqual(await store.active('task', 'task-1'), { revision: 1 });
  assert.equal(store.list('task', 'task-1').length, 2);
  store.close();
  const reopened = await open(ws, anchor);
  assert.deepEqual(await reopened.active('task', 'task-1'), { revision: 1 });
  reopened.close();
});

test('body tampering is detected on reopen', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'original' }));
  store.close();
  const [file] = (await allFiles(join(ws, 'library'))).filter((path) => path.includes('/objects/task/task-1/'));
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.body.objective = 'forged';
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(open(ws, anchor), SlotStoreIntegrityError);
});

test('manifest tampering and a broken chain are detected', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'one' }));
  store.close();
  const manifestFile = (await allFiles(join(ws, 'library'))).find((path) => path.endsWith('/manifests/00000002.json'));
  const data = JSON.parse(await readFile(manifestFile, 'utf8'));
  data.active.task['task-1'].h = 'f'.repeat(64);
  await writeFile(manifestFile, JSON.stringify(data));
  await assert.rejects(open(ws, anchor), SlotStoreIntegrityError);
});

test('a manifest newer than the anchor is ignored (uncommitted generation)', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  store.close();
  const manifests = join(ws, 'library/task-record/root-a/manifests');
  await writeFile(join(manifests, '00000002.json'), JSON.stringify({ garbage: true }));
  const reopened = await open(ws, anchor);
  assert.equal(reopened.snapshot().generation, 1);
  reopened.close();
});

test('rollback of the anchor to an older generation is detected when that manifest is gone', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  await store.transaction((tx) => tx.put('task', 'task-1', { objective: 'one' }));
  store.close();
  const current = await anchor.read('root-a');
  await anchor.write('root-a', { generation: 3, head: current.head });
  await assert.rejects(open(ws, anchor), /manifest generation 3 is missing/);
});

test('concurrent transactions serialize and keep a single latest generation', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  await Promise.all(Array.from({ length: 10 }, (_, index) =>
    store.transaction((tx) => tx.put('task', `task-${index}`, { index }))));
  assert.equal(store.snapshot().generation, 11);
  assert.equal(store.activeAll('task').length, 10);
  assert.deepEqual((await store.verify({ deep: true })).ok, true);
  store.close();
});

test('ids that are not path-safe round-trip without escaping the store directory', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const id = '../escape/带空格';
  await store.transaction((tx) => tx.put('task', id, { ok: true }));
  assert.deepEqual(await store.active('task', id), { ok: true });
  const root = join(ws, 'library').replaceAll('\\', '/');
  const files = await allFiles(root);
  assert.ok(files.every((path) => path.startsWith(root + '/')), 'all files stay inside the store');
  store.close();
});

test('uninitialized roots and unknown versions fail closed', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  await assert.rejects(open(ws, anchor), SlotStoreNotInitializedError);
  const store = await initialize(ws, anchor);
  await assert.rejects(store.get('task', 'missing', 1), SlotStoreError);
  assert.throws(() => store.list('TASK', 'x'), TypeError);
  store.close();
});

test('manifest MACs use the configured key and cannot be produced from public files alone', async () => {
  const body = { format: 'slot-agents/manifest', version: 1, rootId: 'r', generation: 2, prev: null, active: {}, updatedAt: 1 };
  assert.notEqual(hmac(KEY, body), hmac('another-key-0123456789abcdefghij', body));
  assert.equal(canonical({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

test('restoreActive rolls back the pointer set without deleting new versions', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const one = await store.transaction((tx) => tx.put('task', 'task-1', { revision: 1 }));
  const snapshot = store.snapshot().active;
  const two = await store.transaction((tx) => tx.put('task', 'task-1', { revision: 2 }));
  assert.equal(store.activeRef('task', 'task-1').revision, two.revision);
  await store.restoreActive(snapshot);
  assert.equal(store.activeRef('task', 'task-1').revision, one.revision);
  assert.deepEqual(await store.active('task', 'task-1'), { revision: 1 });
  assert.equal(store.list('task', 'task-1').length, 2, 'history survives the rollback');
  store.close();
  const reopened = await open(ws, anchor);
  assert.deepEqual(await reopened.active('task', 'task-1'), { revision: 1 });
  reopened.close();
});

test('a second writer is rejected at open or initialize before touching committed files', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const first = await initialize(ws, anchor);
  await assert.rejects(open(ws, anchor), { code: 'SLOT_STORE_LOCKED' });
  await assert.rejects(initialize(ws, anchor), { code: 'SLOT_STORE_LOCKED' });
  await first.transaction(tx => tx.put('task', 't1', { value: 1 }));
  first.close();
  const reopened = await open(ws, anchor);
  assert.deepEqual(await reopened.active('task', 't1'), { value: 1 });
  await reopened.verify({ deep: true });
  reopened.close();
});

test('simultaneous opens elect only one root owner and roots remain independent', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const initial = await initialize(ws, anchor);
  initial.close();
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => open(ws, anchor)));
  const winners = results.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  assert.ok(results.filter(result => result.status === 'rejected').every(result => result.reason.code === 'SLOT_STORE_LOCKED'));
  const other = await initialize(ws, anchor, 'root-b');
  other.close();
  winners[0].value.close();
  const reopened = await open(ws, anchor);
  reopened.close();
});

test('workspace symlink aliases cannot acquire another owner', async (t) => {
  const ws = await workspace();
  const aliases = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  t.after(() => rm(aliases, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const alias = join(aliases, 'alias');
  await symlink(ws, alias, directoryLinkType);
  await assert.rejects(open(alias, anchor), { code: 'SLOT_STORE_LOCKED' });
  store.close();
  const reopened = await open(alias, anchor);
  reopened.close();
});

test('failed initialization and open release ownership for legitimate retry', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const write = anchor.write.bind(anchor);
  anchor.write = async () => { throw new Error('initialize failed'); };
  await assert.rejects(initialize(ws, anchor), /initialize failed/);
  anchor.write = write;
  const store = await initialize(ws, anchor);
  store.close();
  await assert.rejects(initialize(ws, anchor), /already initialized/);
  const rootPath = join(store.rootDir, 'root.json');
  const original = await readFile(rootPath, 'utf8');
  await writeFile(rootPath, '{}');
  await assert.rejects(open(ws, anchor), /identity mismatch/);
  await writeFile(rootPath, original);
  const reopened = await open(ws, anchor);
  reopened.close();
});

test('lost acknowledgement during initialize releases ownership and allows open', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const write = anchor.write.bind(anchor);
  anchor.write = async (id, value) => { await write(id, value); throw new Error('ack lost'); };
  await assert.rejects(initialize(ws, anchor), /ack lost/);
  anchor.write = write;
  const reopened = await open(ws, anchor);
  assert.equal(reopened.snapshot().generation, 1);
  assert.equal(reopened.rootAuthenticated, true);
  reopened.close();
});

test('close drains in-flight and queued commits before releasing ownership', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  let finish;
  let started;
  const waiting = new Promise(resolve => { finish = resolve; });
  const entered = new Promise(resolve => { started = resolve; });
  const first = store.transaction(async tx => {
    started();
    await waiting;
    tx.put('task', 'one', { value: 1 });
  });
  await entered;
  const second = store.transaction(tx => tx.put('task', 'two', { value: 2 }));
  const closing = store.close();
  assert.equal(store.close(), closing);
  assert.throws(() => store.transaction(() => {}), /closed/);
  await assert.rejects(open(ws, anchor), { code: 'SLOT_STORE_LOCKED' });
  finish();
  await Promise.all([first, second, closing]);
  const reopened = await open(ws, anchor);
  assert.equal(reopened.snapshot().generation, 3);
  assert.deepEqual(await reopened.active('task', 'two'), { value: 2 });
  reopened.close();
});

test('a lock with changed ownership metadata is never deleted by close', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const store = await initialize(ws, new MemoryAnchor());
  const lock = join(store.rootDir, '.writer.lock');
  const original = await readFile(lock, 'utf8');
  const changed = JSON.stringify({ ...JSON.parse(original), token: 'not-this-owner' });
  await writeFile(lock, changed);
  assert.throws(() => store.close(), /ownership lost/);
  assert.equal(await readFile(lock, 'utf8'), changed);
  await writeFile(lock, original);
  store.close();
});

function childStore(ws, body) {
  return spawn(process.execPath, ['--input-type=module', '-e', `
    import { SlotStore } from ${JSON.stringify(new URL('../../src/store/slot-store.js', import.meta.url).href)};
    const workspace = ${JSON.stringify(ws)};
    const key = ${JSON.stringify(KEY)};
    ${body}
  `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
}

test('another process cannot open a live writer root', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const store = await initialize(ws, new MemoryAnchor());
  const child = childStore(ws, `
    const anchor = { read: async () => { throw new Error('anchor read must not be reached'); }, write: async () => {} };
    try { await SlotStore.open({ workspace, rootId: 'root-a', key, anchor }); process.exitCode = 2; }
    catch (error) { if (error.code !== 'SLOT_STORE_LOCKED') { console.error(error); process.exitCode = 3; } }
  `);
  let stderr = '';
  child.stderr.on('data', data => { stderr += data; });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, stderr);
  const value = store.snapshot();
  store.close();
  const next = childStore(ws, `
    const value = ${JSON.stringify({ generation: value.generation, head: value.head })};
    const anchor = { read: async () => value, write: async () => {} };
    const store = await SlotStore.open({ workspace, rootId: 'root-a', key, anchor });
    await store.verify({ deep: true });
    await store.close();
  `);
  let nextStderr = '';
  next.stderr.on('data', data => { nextStderr += data; });
  const [nextCode] = await once(next, 'exit');
  assert.equal(nextCode, 0, nextStderr);
});

test('a crashed process leaves a fail-safe lock without arbitrary expiry or PID eviction', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const child = childStore(ws, `
    let value;
    const anchor = { read: async () => value ?? null, write: async (_id, next) => { value = next; } };
    await SlotStore.initialize({ workspace, rootId: 'root-a', key, anchor });
    process.send(value);
    setInterval(() => {}, 1000);
  `);
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  const [[value]] = await Promise.all([once(child, 'message')]);
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
  const anchor = new MemoryAnchor();
  anchor.values.set('root-a', value);
  const lock = join(ws, 'library/task-record/root-a/.writer.lock');
  const before = await readFile(lock, 'utf8');
  await assert.rejects(open(ws, anchor), /live or stale.*no automatic expiry/);
  await assert.rejects(initialize(ws, anchor), { code: 'SLOT_STORE_LOCKED' });
  assert.equal(await readFile(lock, 'utf8'), before, 'dead owner metadata remains untouched');
});

test('a legitimate reopen can retry a signed uncommitted successor without clobbering history', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const write = anchor.write.bind(anchor);
  anchor.write = async () => { throw new Error('anchor unavailable'); };
  await assert.rejects(store.transaction(tx => tx.put('task', 'retry', { value: 'orphan' })), /anchor unavailable/);
  store.close();
  anchor.write = write;
  const reopened = await open(ws, anchor);
  assert.equal(reopened.activeRef('task', 'retry'), undefined);
  const ref = await reopened.transaction(tx => tx.put('task', 'retry', { value: 'committed' }));
  assert.equal(ref.revision, 2);
  assert.deepEqual(await reopened.get('task', 'retry', 1), { value: 'orphan' });
  await reopened.verify({ deep: true });
  reopened.close();
});

test('new root markers are authenticated by genesis, including on later generations', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor, 'root-a', { flow: { id: 'trusted' } });
  assert.equal(store.rootAuthenticated, true);
  await store.transaction(tx => tx.put('task', 'one', { value: 1 }));
  store.close();
  const rootPath = join(store.rootDir, 'root.json');
  const original = await readFile(rootPath, 'utf8');
  await writeFile(rootPath, JSON.stringify({ ...JSON.parse(original), flow: { id: 'forged' } }));
  await assert.rejects(open(ws, anchor), /authenticated genesis hash/);
  await writeFile(rootPath, original);
  const reopened = await open(ws, anchor);
  assert.equal(reopened.rootAuthenticated, true);
  reopened.close();
});

test('legacy roots remain readable but explicitly unauthenticated', async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  store.close();
  const manifestPath = join(store.rootDir, 'manifests/00000001.json');
  const { head: _head, rootHash: _rootHash, ...legacy } = JSON.parse(await readFile(manifestPath, 'utf8'));
  const head = hmac(KEY, legacy);
  await writeFile(manifestPath, JSON.stringify({ ...legacy, head }));
  await anchor.write('root-a', { generation: 1, head });
  const reopened = await open(ws, anchor);
  assert.equal(reopened.rootAuthenticated, false);
  await reopened.transaction(tx => tx.put('task', 'one', { value: 1 }));
  reopened.close();
  const later = await open(ws, anchor);
  assert.equal(later.rootAuthenticated, false, 'normal commits do not silently bless legacy metadata');
  later.close();
});

for (const acknowledged of [false, true]) test(`anchor failure retry reconciles disk (anchor advanced: ${acknowledged})`, async (t) => {
  const ws = await workspace();
  t.after(() => rm(ws, { recursive: true, force: true }));
  const anchor = new MemoryAnchor();
  const store = await initialize(ws, anchor);
  const before = store.snapshot();
  const write = anchor.write.bind(anchor);
  anchor.write = async (id, value) => {
    if (acknowledged) await write(id, value);
    throw new Error('injected anchor failure');
  };
  await assert.rejects(store.transaction(tx => {
    tx.put('task', 'retry', { value: 'first' });
    tx.put('state', 'retry', { value: 'first' });
  }), /injected anchor failure/);
  assert.equal(store.snapshot().generation, before.generation + Number(acknowledged));
  assert.deepEqual(await store.active('task', 'retry'), acknowledged ? { value: 'first' } : undefined);
  await assert.rejects(open(ws, anchor), { code: 'SLOT_STORE_LOCKED' });
  anchor.write = write;
  const ref = await store.transaction(tx => {
    tx.put('state', 'retry', { value: 'second' });
    return tx.put('task', 'retry', { value: 'second' });
  });
  assert.equal(ref.revision, 2);
  await assert.rejects(store.transaction(tx => { tx.put('task', 'retry', { value: 'third' }); throw new Error('abort'); }), /abort/);
  assert.deepEqual(await store.active('task', 'retry'), { value: 'second' });
  store.close();
  const reopened = await open(ws, anchor);
  assert.deepEqual(await reopened.active('task', 'retry'), { value: 'second' });
  assert.deepEqual(await reopened.active('state', 'retry'), { value: 'second' });
  await reopened.verify({ deep: true });
  assert.deepEqual(await reopened.get('task', 'retry', 1), { value: 'first' });
  reopened.close();
});

// Read legacy state bodies without opening the source store or touching its anchor.
// The rehearsal uses an ephemeral signing key and isolated writer lock.
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join, resolve, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { SlotStore } from '../src/store/slot-store.js';
import { readJson } from '../src/store/files.js';
import { decodeState } from '../src/store/state-codec.js';
import { sha256 } from '../src/store/canonical.js';

if (process.argv.length !== 3) throw new Error('Pass one module-state revision directory');
const source = resolve(process.argv[2]);
const names = (await readdir(source)).filter(n => /^[1-9]\d*\.json$/.test(n)).sort((a,b) => parseInt(a) - parseInt(b));
assert.ok(names.length);
const parent = await realpath(tmpdir());
const workspace = await mkdtemp(join(parent, 'slot-rehearsal-'));
const rootId = 'rehearsal';
let head, store;
const options = { workspace, rootId, key: randomBytes(32), anchor: {
  async read() { return head; }, async write(_, value) { head = value; },
} };
try {
  store = await SlotStore.initialize(options);
  const target = join(workspace, 'library/task-record', rootId, 'objects/module-state', rootId);
  const hashes = [];
  for (const name of names) {
    const path = join(source, name);
    const sourceRecord = await decodeState(path, await readJson(path));
    assert.equal(sha256(sourceRecord.body), sourceRecord.hash);
    const { revision } = await store.transaction(tx => tx.put('module-state', rootId, sourceRecord.body));
    if (revision <= hashes.length) continue;
    hashes.push(sourceRecord.hash);
    const file = join(target, `${revision}.json`);
    const envelope = await decodeState(file, JSON.parse(await readFile(file, 'utf8')));
    await writeFile(file, JSON.stringify(envelope, null, 2) + '\n');
  }
  const before = await store.storageMaintenance('clean');
  const start = performance.now();
  const after = await store.storageMaintenance('migrate');
  const migrationMs = performance.now() - start;
  await store.close();
  const reopen = performance.now();
  store = await SlotStore.open(options);
  const reopenMs = performance.now() - reopen;
  for (const [i, hash] of hashes.entries()) assert.equal(sha256(await store.get('module-state', rootId, i + 1)), hash);
  console.log(JSON.stringify({ before, after, migrationMs, reopenMs, verified: hashes.length }));
} finally {
  await store?.close();
  assert.equal(await realpath(workspace), workspace);
  assert.equal(dirname(workspace), parent);
  assert.match(basename(workspace), /^slot-rehearsal-[a-zA-Z0-9]+$/);
  await rm(workspace, { recursive: true });
}

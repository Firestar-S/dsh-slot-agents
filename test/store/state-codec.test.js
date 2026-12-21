import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { contentRefs, decodeState, encodeState, isStateEncoded } from '../../src/store/state-codec.js';
import { encodeSnapshot } from '../../src/store/snapshot-codec.js';
import { sha256 } from '../../src/store/canonical.js';
import { canCreateFileSymlinks, directoryLinkType } from '../support/platform-fs.js';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'slot-codec-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'objects/module-state/root');
  await mkdir(dir, { recursive: true });
  const path = n => join(dir, `${n}.json`);
  const content = join(root, 'content');
  async function save(envelope, previous = true) {
    const file = path(envelope.revision);
    const text = await encodeState(file, envelope, previous);
    await writeFile(file, text);
    return JSON.parse(text);
  }
  return { path, content, save };
}
function state(revision) {
  const payload = { text: '@正文🎯'.repeat(3000) };
  const body = { deliveries: [{ payload, envelope: { payload } }], literal: '@' + 'a'.repeat(64),
    weird: JSON.parse('{"__proto__":"@@","constructor":"@"}'), revision };
  return { format: 'slot-agents/slot', version: 1, kind: 'module-state', id: 'root', revision, body, hash: sha256(body), mac: 'a'.repeat(64) };
}

test('deduplicates CAS across revisions and restores signed envelopes from bounded splices', async t => {
  const { path, content, save } = await fixture(t);
  for (let n = 1; n <= 21; n++) {
    const current = state(n);
    const frame = await save(current, n === 2 ? state(1) : true);
    assert.ok(isStateEncoded(frame));
    assert.equal(frame.base, n % 10 === 1 ? null : n - 1);
    assert.equal(contentRefs(frame).length, 1);
    assert.deepEqual(await decodeState(path(n), frame), current);
  }
  assert.equal((await readdir(content)).length, 1);
  await writeFile(path(10), '{}');
  assert.deepEqual(await decodeState(path(11), JSON.parse(await readFile(path(11)))), state(11));
});

test('legacy, missing, nonconsecutive and tiny bases are never required', async t => {
  const { path, save } = await fixture(t);
  const legacy = JSON.parse(await encodeSnapshot(state(1)));
  assert.deepEqual(contentRefs(legacy), []);
  assert.deepEqual(await decodeState(path(1), legacy), state(1));
  await writeFile(path(1), JSON.stringify(legacy));
  assert.equal((await save(state(2))).base, null);
  assert.equal((await save(state(3), state(1))).base, null);
  assert.equal((await save(state(5), state(4))).base, null);
  assert.equal((await save({ ...state(6), body: { small: 1 } })).base, null);
});

test('rejects corrupt bodies, arbitrary references, dependency jumps and CAS substitution', async t => {
  const { path, content, save } = await fixture(t);
  await save(state(1));
  const frame = await save(state(2));
  for (const patch of [{ refs: ['../bad'] }, { refs: [] }, { base: 2 }, { base: '../1' },
    { patch: [-1, 0, ''] }, { patch: [Number.MAX_SAFE_INTEGER, 0, ''] }, { digest: 'bad' }]) {
    await assert.rejects(decodeState(path(2), { ...frame, ...patch }));
  }
  await writeFile(join(content, frame.refs[0] + '.json'), '{"format":"slot-agents/content-v1","value":null}');
  await assert.rejects(decodeState(path(2), frame));
  await assert.rejects(save(state(3)));
});

test('never follows a redirected content directory', async t => {
  const { content, save } = await fixture(t);
  await symlink(join(content, '..', 'objects'), content, directoryLinkType);
  await assert.rejects(save(state(1)));
});

test('never follows a previous revision file symlink', async t => {
  if (!(await canCreateFileSymlinks())) {
    t.skip('file symlinks cannot be created without Windows Developer Mode or SeCreateSymbolicLinkPrivilege');
    return;
  }
  const { path, save } = await fixture(t);
  await symlink(path(5), path(1));
  await assert.rejects(save(state(2)));
});

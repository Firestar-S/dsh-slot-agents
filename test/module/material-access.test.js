import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, writeFile, rm, symlink, link } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { accessMaterial, validateMaterials } from '../../src/runtime/material-access.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'materials-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  for (const dir of ['view/sub', 'view-old', 'library/task-record']) await mkdir(join(base, dir), { recursive: true });
  await writeFile(join(base, 'view/sub/a'), '🚀甲乙\nneedle 1\r\nneedle 2');
  await writeFile(join(base, 'view/img'), Buffer.from(png, 'base64'));
  await writeFile(join(base, 'view-old/secret'), 'needle SECRET');
  await writeFile(join(base, 'library/task-record/secret'), 'needle SECRET');
  return { base, run: (request, roots = ['view']) => accessMaterial(base, roots, request) };
}

test('grants are portable, relative, explicit, and never include internal records', () => {
  assert.deepEqual(validateMaterials(['./view/', 'view', 'view\\sub']), ['view', 'view/sub']);
  for (const roots of [undefined, [], Array(1), Array(129).fill('x'), ...['', '.', '/', '../x', 'view/../x', 'C:dir', 'file:ads', '\\\\host\\x', 'a//b', 'x. ', 'nul.txt', 'COM1', 'LIBRARY\\task-record/x', 'library/task-record'].map(s => [s])]) {
    assert.throws(() => validateMaterials(roots));
  }
});

test('list, text and literal recursive search paginate without splitting Unicode or repeating nested grants', async t => {
  const { run } = await fixture(t);
  assert.deepEqual((await run({ operation: 'list' })).items, [{ path: 'view', type: 'directory' }]);
  const first = await run({ operation: 'list', path: 'view', limit: 1 });
  assert.equal(first.nextOffset, 1);
  assert.deepEqual((await run({ operation: 'list', path: 'view', offset: first.nextOffset })).items, [{ path: 'view/sub', type: 'directory' }]);
  const read = { operation: 'read', path: 'view/sub/a', limit: 2 };
  assert.equal((await run(read)).text, '🚀甲');
  assert.equal((await run({ ...read, offset: 2 })).text, '乙\n');
  const search = { operation: 'search', query: 'needle', limit: 1 };
  assert.deepEqual(await run(search), { items: [{ path: read.path, line: 2, text: 'needle 1' }], truncated: true, nextOffset: 1 });
  assert.deepEqual(await run({ ...search, offset: 1 }, ['view', read.path]), { items: [{ path: read.path, line: 3, text: 'needle 2' }], truncated: false, nextOffset: null });
  assert.equal((await run({ ...search, query: '.*' }, [read.path])).items.length, 0);
  assert.deepEqual(await run({ operation: 'image', path: 'view/img' }, ['view/img']), { mimeType: 'image/png', data: png });
  await assert.rejects(run({ operation: 'image', path: read.path }));
  await assert.rejects(run({ operation: 'read', path: 'view/img' }));
});

test('all operations reject escape, missing and forbidden requests with one sanitized error', async t => {
  const { run } = await fixture(t);
  for (const operation of ['read', 'image', 'search', 'list']) {
    for (const path of ['view/../view-old', 'view-old/secret', 'view/missing', 'VIEW-OLD/secret', 'library/task-record/secret']) {
      await assert.rejects(run({ operation, path, query: 'needle' }, ['view', 'library']), { message: 'Material unavailable or outside the authorized scope' });
    }
  }
  for (const options of [{ limit: 0 }, { limit: 8193 }, { offset: -1 }, { offset: 1.2 }]) await assert.rejects(run({ operation: 'list', ...options }));
  await assert.rejects(run({ operation: 'list' }, []));
  assert.deepEqual((await run({ operation: 'list', path: 'library' }, ['library'])).items, []);
  assert.deepEqual((await run({ operation: 'search', query: 'needle' }, ['library'])).items, []);
});

test('junctions/symlinks and hard links cannot enter direct access, listing or search', async t => {
  const { run, base } = await fixture(t);
  await symlink(join(base, 'view-old'), join(base, 'view/hidden-link'), 'junction');
  await link(join(base, 'view-old/secret'), join(base, 'view/hidden-file'));
  for (const path of ['view/hidden-link/secret', 'view/hidden-file']) await assert.rejects(run({ operation: 'read', path }));
  assert.doesNotMatch(JSON.stringify(await run({ operation: 'list', path: 'view' })), /hidden/);
  assert.doesNotMatch(JSON.stringify(await run({ operation: 'search', query: 'needle' })), /hidden|SECRET/);
});

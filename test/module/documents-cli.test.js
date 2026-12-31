import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../scripts/document.mjs';
import { AssetLibrary } from '../../src/module/assets.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'documents-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, root: join(dir, 'library'), file: join(dir, 'input.md'), out: join(dir, 'copy.md') };
}

test('document CLI: dry run, explicit publication, metadata and lossless exact revision export', async t => {
  const { dir, root, file, out } = await fixture(t);
  const original = Buffer.from('\uFEFF---\r\ntitle: 草稿\r\n---\r\n# 计划 🙂  \r\n\n结尾');
  await writeFile(file, original);
  const args = ['import', file, root, 'brief', '--title', '简报', '--description', '原稿', '--tag', 'a', '--tag', 'b'];
  const preview = await main(args);
  assert.equal(preview.apply, false);
  assert.equal(preview.bytes, original.length);
  assert.deepEqual(await readdir(dir), ['input.md']);
  const ref = await main([...args, '--apply']);
  assert.deepEqual(await main([...args, '--apply']), ref);
  const entry = await new AssetLibrary({ workspace: dir, root }).resolve('documents', ref);
  assert.deepEqual(entry.body.tags, ['a', 'b']);
  assert.equal(entry.body.description, '原稿');
  assert.deepEqual((await main(['list', root])).entries, [{ ...ref, title: '简报' }]);
  await writeFile(file, '新内容\n');
  const next = await main([...args, '--apply']);
  assert.equal(next.revision, ref.revision + 1);
  const cmd = ['export', root, ref.id, String(ref.revision)];
  await assert.rejects(main([...cmd, next.hash, out]), /digest mismatch/);
  await assert.rejects(main([...cmd, ref.hash, join(entry.packageRoot, 'extra.md')]), /outside the library/);
  await main([...cmd, ref.hash, out]);
  assert.deepEqual(await readFile(out), original);
  await assert.rejects(main([...cmd, ref.hash, file]), /EEXIST/);
  assert.equal(await readFile(file, 'utf8'), '新内容\n');
});

test('document CLI: invalid UTF-8, malformed arguments and unsafe IDs do not publish', async t => {
  const { dir, root, file } = await fixture(t);
  const args = ['import', file, root, 'brief'];
  await writeFile(file, Buffer.from([0xff]));
  await assert.rejects(main([...args, '--apply']), { code: 'ERR_ENCODING_INVALID_ENCODED_DATA' });
  await writeFile(file, 'valid');
  await assert.rejects(main([...args, '--force', '--apply']));
  await assert.rejects(main(['import', file, root, '..', '--apply']));
  await assert.rejects(main(['import', file, root, '--apply']));
  assert.deepEqual(await readdir(dir), ['input.md']);
});

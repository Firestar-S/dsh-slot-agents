import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempWorkspace } from '../support/temp.js';
import { pruneEmptyPackageDirs } from '../../src/store/package-hygiene.js';

const exists = path => access(path).then(() => true, () => false);

test('empty package id directories are reported and only removed on apply', async t => {
  const workspace = await tempWorkspace('package-hygiene-');
  const root = join(workspace, 'library');
  const empty = join(root, 'module', 'empty-id');
  const keep = join(root, 'module', 'keep-id');
  const locked = join(root, 'skill', 'locked-id');
  await mkdir(empty, { recursive: true });
  await mkdir(keep, { recursive: true });
  await mkdir(locked, { recursive: true });
  await writeFile(join(keep, '1.json'), '{}');
  await writeFile(join(locked, '.writer.lock'), '{"pid":1}\n');

  const dry = await pruneEmptyPackageDirs(workspace);
  assert.deepEqual(dry.empty, [empty]);
  assert.deepEqual(dry.removed, []);
  assert.deepEqual(dry.errors, []);
  assert.equal(await exists(empty), true);

  const applied = await pruneEmptyPackageDirs(workspace, { apply: true });
  assert.deepEqual(applied.removed, [empty]);
  assert.equal(await exists(empty), false);
  assert.equal(await exists(keep), true);
  assert.equal(await exists(locked), true);
});

test('a missing library is a clean empty scan', async t => {
  const workspace = await tempWorkspace('package-hygiene-empty-');
  const result = await pruneEmptyPackageDirs(workspace, { apply: true });
  assert.deepEqual(result.empty, []);
  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.errors, []);
});

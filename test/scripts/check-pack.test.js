import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

async function fixture(t, paths, files = ['src', 'library']) {
  const cwd = await mkdtemp(join(tmpdir(), 'slot-pack-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, 'scripts'));
  await copyFile(new URL('../../scripts/check-pack.mjs', import.meta.url), join(cwd, 'scripts/check-pack.mjs'));
  await writeFile(join(cwd, 'package.json'), JSON.stringify({ files }));
  for (const path of ['src/plugin.js', ...paths]) {
    await mkdir(dirname(join(cwd, path)), { recursive: true });
    await writeFile(join(cwd, path), 'private-content-marker');
  }
  return { cwd, run: () => spawnSync(process.execPath, ['scripts/check-pack.mjs'], { cwd, encoding: 'utf8' }) };
}

test('approved example files pass and non-shipped records are ignored', async t => {
  const { run } = await fixture(t, ['library/skill/sum-check/1/bin/check.mjs',
    'library/task-record/README.md', 'library/task-record/run.json'],
  ['src', 'library/skill', 'library/task-record/README.md']);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
});

test('reject unpublished assets, versions, extra files, records and local credentials', async t => {
  const paths = ['library/module/personal/1/manifest.json', 'library/document/slot-agents-test-brief/3/definition.json',
    'library/document/slot-agents-test-brief/2/unpublished.md',
    'library/skill/sum-check/1/bin/extra.mjs', 'library/task-record/run.json', 'src/.env.local',
    'src/nested/.npmrc', 'src/key.pem', 'src/debug.log', 'src/tmp/cache.json'];
  const { run } = await fixture(t, paths);
  const result = run();
  assert.equal(result.status, 1);
  for (const path of paths) assert.ok(result.stderr.includes(path), result.stderr);
  assert.doesNotMatch(result.stderr, /private-content-marker/);
});

test('reject noncanonical explicit paths', async t => {
  const { run } = await fixture(t, ['library/private.json'], ['src', './library/private.json']);
  assert.match(run().stderr, /canonical relative path/);
});

test('reject symlinks in directories and in explicit path ancestors', async t => {
  const { cwd, run } = await fixture(t, ['private/README.md'], ['src', 'library/README.md']);
  for (const name of ['src/link', 'library']) {
    await symlink(join(cwd, 'private'), join(cwd, name), 'junction');
  }
  const result = run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not a regular file/);
  assert.match(result.stderr, /symlink or special file/);
});

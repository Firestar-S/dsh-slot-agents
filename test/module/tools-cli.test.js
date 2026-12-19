import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../scripts/tool.mjs', import.meta.url));
async function cli(...args) {
  return JSON.parse((await promisify(execFile)(process.execPath, [script, ...args])).stdout);
}

test('tool CLI: explicit publication and exact trusted execution with validated input', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tools-cli-'));
  const draft = join(dir, 'draft'), lib = join(dir, 'library');
  await cli('init', draft, 'counter');
  await assert.rejects(cli('init', draft, 'replacement'), /EEXIST/);
  const source = join(draft, 'bin', 'count.mjs');
  const body = (await cli('validate', draft)).body;
  assert.equal(body.id, 'counter');
  assert.equal((await cli('publish', draft, lib)).apply, false);
  await assert.rejects(cli('publish', draft, lib, '--force'));
  assert.deepEqual(await readdir(dir), ['draft']);
  const ref = await cli('publish', draft, lib, '--apply');
  assert.deepEqual(await cli('publish', draft, lib, '--apply'), ref);
  const listing = await cli('list', lib);
  assert.deepEqual(listing.entries, [{ ...ref, title: body.title }]);
  const run = ['test', lib, ref.id, String(ref.revision)];
  const args = '{"text":"小😀"}', flag = '--execute-trusted-code';
  await assert.rejects(cli(...run, ref.hash, args));
  await assert.rejects(cli(...run, '0'.repeat(64), args, flag));
  await assert.rejects(cli(...run, ref.hash, '{}', flag));
  assert.deepEqual(await cli(...run, ref.hash, args, flag), { ...ref, result: { count: 2 } });
  await writeFile(source, (await readFile(source, 'utf8')) + '\n');
  assert.equal((await cli('publish', draft, lib, '--apply')).revision, 2);
  await writeFile(join(draft, 'definition.json'), JSON.stringify({ ...body, entry: '../outside.mjs' }));
  await assert.rejects(cli('publish', draft, lib, '--apply'));
});

test('tool CLI: validation, publication and listing never execute a draft', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tools-cli-'));
  const dir = join(root, 'draft'), lib = join(root, 'library');
  await cli('init', dir, 'no-execute');
  const marker = join(root, 'unsafe-execution');
  await writeFile(join(dir, 'bin', 'count.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed');`);
  await cli('validate', dir);
  await cli('publish', dir, lib, '--apply');
  await cli('list', lib);
  assert.ok(!(await readdir(root)).includes('unsafe-execution'));
});

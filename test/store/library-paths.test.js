import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { libraryRoot, taskRecordDir } from '../../src/store/library-paths.js';

test('always uses the session workspace library, even beside plugin checkouts', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'slot-agents-library-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  for (const name of ['slot-agents', 'dsh-slot-agents']) {
    const checkout = join(workspace, name);
    await mkdir(join(checkout, '.git'), { recursive: true });
    await mkdir(join(checkout, 'src', 'store'), { recursive: true });
    await writeFile(join(checkout, 'src', 'store', 'library-paths.js'), '');
  }
  assert.equal(libraryRoot(workspace), join(workspace, 'library'));
  assert.equal(taskRecordDir(workspace, 'root-one'), join(workspace, 'library', 'task-record', 'root-one'));
});

import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const created = new Set();
let installed = false;

function installSweeper() {
  if (installed) return;
  installed = true;
  // Cleanup is deferred to process exit: it must never run before a later
  // `t.after` hook that still needs the workspace (for example closing a store
  // and releasing its writer lock inside the directory).
  process.on('exit', () => {
    for (const directory of created) {
      try { rmSync(directory, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  });
}

/** Create a per-test workspace that this test process removes when it exits. */
export async function tempWorkspace(prefix) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  installSweeper();
  created.add(directory);
  return directory;
}

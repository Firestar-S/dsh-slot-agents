import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Directory junctions are real reparse points that lstat() reports as symbolic
// links on Windows, but unlike file symlinks they do not require Developer Mode
// or SeCreateSymbolicLinkPrivilege. POSIX ignores the extra type argument.
export const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';

let fileLinkProbe;

/** Probe once per test process whether this account can create file symlinks. */
export function canCreateFileSymlinks() {
  fileLinkProbe ??= (async () => {
    const root = await mkdtemp(join(tmpdir(), 'slot-agents-symlink-probe-'));
    try {
      const target = join(root, 'target.txt');
      await writeFile(target, 'target');
      await symlink(target, join(root, 'link.txt'));
      return true;
    } catch (error) {
      if (['EPERM', 'EACCES', 'ENOTSUP', 'ENOSYS'].includes(error?.code)) return false;
      throw error;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  })();
  return fileLinkProbe;
}

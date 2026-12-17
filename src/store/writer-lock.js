import { randomBytes } from 'node:crypto';
import { constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join } from 'node:path';

const owners = new Map();
const FILE = '.writer.lock';

export class RootWriterLockError extends Error {
  constructor(message, options) {
    super(message, options);
    this.code = 'SLOT_STORE_LOCKED';
  }
}

/**
 * Cooperative, local-filesystem root-lifetime exclusion, not a security boundary.
 * wx creation is the cross-process arbitration point; realpath also unifies
 * symlink aliases. A crashed/unknown owner is NEVER evicted by PID or timeout:
 * PID reuse, partial metadata, and concurrent reapers cannot prove abandonment.
 * Recovery requires an operator to establish that all owners have stopped before
 * removing the stale file. Do not remove a lock merely because it is old.
 */
export async function acquireRootWriterLock(rootDir) {
  await mkdir(rootDir, { recursive: true });
  const directory = await realpath(rootDir);
  const path = join(directory, FILE);
  // Validate the exact absolute deletion target before ever creating/removing it.
  if (!isAbsolute(path) || dirname(path) !== directory || basename(path) !== FILE) {
    throw new RootWriterLockError('invalid root writer lock path');
  }
  if (owners.has(directory)) throw new RootWriterLockError(`root '${directory}' already has an exclusive writer in this process`);
  let fd;
  try { fd = openSync(path, 'wx', 0o600); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    throw new RootWriterLockError(`root '${directory}' has an exclusive writer lock (live or stale); no automatic expiry; confirm all owners have stopped before manual recovery`, { cause: error });
  }
  let identity;
  let token;
  try {
    identity = fstatSync(fd);
    token = randomBytes(32).toString('hex');
  } catch (error) {
    // If identity cannot be established, leave a fail-safe stale lock rather
    // than unlinking an unverified pathname; always release the descriptor.
    closeSync(fd);
    throw error;
  }
  owners.set(directory, token);
  const sameFile = (stat) => stat.isFile() && stat.dev === identity.dev && stat.ino === identity.ino;
  let released = false;

  function assertOwned() {
    if (released || owners.get(directory) !== token) throw new RootWriterLockError('exclusive writer ownership was released');
    let check;
    try {
      // O_NOFOLLOW prevents substituting a symlink at the lock pathname.
      check = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      if (!sameFile(lstatSync(path)) || !sameFile(fstatSync(check)) || JSON.parse(readFileSync(check, 'utf8')).token !== token) {
        throw new Error('writer lock identity changed');
      }
    } catch (error) {
      throw new RootWriterLockError(`exclusive writer ownership lost for '${directory}'; refusing to remove an unowned lock`, { cause: error });
    } finally { if (check !== undefined) closeSync(check); }
  }

  try {
    writeFileSync(fd, JSON.stringify({ format: 'slot-agents/writer-lock', version: 1, pid: process.pid, token }) + '\n');
    fsyncSync(fd);
  } catch (error) {
    // Even incomplete metadata belongs to this descriptor, but only unlink if
    // the exact pathname still names the inode we exclusively created.
    try { if (sameFile(lstatSync(path))) unlinkSync(path); }
    finally { owners.delete(directory); closeSync(fd); }
    throw error;
  }

  return {
    directory,
    assertOwned,
    release() {
      if (released) return;
      assertOwned();
      // No compliant contender can replace the lock while it exists. As with
      // workspace files, hostile unlink/rename is outside cooperative exclusion.
      unlinkSync(path);
      released = true;
      owners.delete(directory);
      closeSync(fd);
    },
  };
}

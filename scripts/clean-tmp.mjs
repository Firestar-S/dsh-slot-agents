#!/usr/bin/env node
import { lstat, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Fixture prefixes used by this suite. mkdtemp appends six random characters,
// so requiring that suffix avoids deleting unrelated user directories.
const FIXTURE_TEMPLATES = [
  'slot-agents-verify-',
  'slot-agents-summary-test-',
  'slot-audit-core-',
  'audit-host-created-',
  'authoring-runtime-test-',
  'dashboard-backend-',
  'discovery-test-',
  'module-assets-',
  'module-conversation-',
  'module-dashboard-serial-',
  'module-derive-',
  'module-inline-empty-',
  'module-migration-',
  'module-parallel-',
  'module-plugin-test-',
  'module-runtime-test-',
  'module-supervision-',
  'native-authoring-',
  'native-module-store-',
  'native-recovery-runtime-',
  'native-replay-',
  'native-replay-alias-',
  'recovery-routes-',
  'recovery-service-',
  'task-dossier-',
];
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fixturePattern = new RegExp(`^(?:${FIXTURE_TEMPLATES.map(escape).join('|')})[A-Za-z0-9]{6}$`);
const logPattern = /^slot-agents-verify-[A-Za-z0-9._-]+\.log$/;

const args = new Set(process.argv.slice(2));
if (args.has('--help') || args.has('-h')) {
  console.log('Usage: node scripts/clean-tmp.mjs [--dry-run] [--force]');
  console.log('Removes this suite\'s leftover temporary test directories and verification logs.');
  console.log('Entries newer than 5 minutes are kept to protect a concurrent test run; --force overrides.');
  process.exit(0);
}
const dryRun = args.has('--dry-run');
const force = args.has('--force');
const maxAgeMs = 5 * 60 * 1000;
const now = Date.now();
const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;

async function sizeOf(path) {
  let total = 0;
  let entries;
  try { entries = await readdir(path, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const child = join(path, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += await sizeOf(child);
      else total += (await lstat(child)).size;
    } catch { /* raced with another process */ }
  }
  return total;
}

const candidates = [];
let entries;
try { entries = await readdir(tmpdir(), { withFileTypes: true }); } catch (error) {
  console.error(`Cannot read ${tmpdir()}: ${error.message}`);
  process.exit(1);
}
for (const entry of entries) {
  if (entry.isSymbolicLink()) continue;
  if (!fixturePattern.test(entry.name) && !(entry.isFile() && logPattern.test(entry.name))) continue;
  const path = join(tmpdir(), entry.name);
  try {
    const info = await lstat(path);
    if (uid !== undefined && info.uid !== uid) continue;
    // A directory may still be in use by a concurrent test; a completed log
    // file is closed and can be reclaimed immediately.
    if (!force && info.isDirectory() && now - info.mtimeMs < maxAgeMs) continue;
    candidates.push({ path, directory: info.isDirectory(), size: info.isDirectory() ? await sizeOf(path) : info.size });
  } catch { /* raced with another process */ }
}

if (!candidates.length) {
  console.log(`No stale slot-agents test artifacts in ${tmpdir()}.`);
  process.exit(0);
}
const bytes = candidates.reduce((sum, item) => sum + item.size, 0);
const mib = (bytes / 1024 / 1024).toFixed(2);
for (const item of candidates) console.log(`${dryRun ? 'would remove' : 'remove'} ${item.path}`);
if (dryRun) {
  console.log(`Dry run: ${candidates.length} paths, ${mib} MiB.`);
  process.exit(0);
}
let removed = 0;
for (const item of candidates) {
  try {
    await rm(item.path, { recursive: item.directory, force: true });
    removed++;
  } catch (error) {
    console.error(`Failed to remove ${item.path}: ${error.message}`);
  }
}
console.log(`Removed ${removed}/${candidates.length} paths (${mib} MiB) from ${tmpdir()}.`);
process.exit(removed === candidates.length ? 0 : 1);

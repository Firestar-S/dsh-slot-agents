#!/usr/bin/env node
/**
 * Fail `npm pack` before it ships workspace data.
 *
 * `files` is a whitelist, but it whitelists whole directories that also hold
 * runtime state (task records, talent templates, staging drafts, catalog
 * artifacts for non-ASCII ids). Those are created by normal use, so a pack
 * must be checked rather than assumed. Run: node scripts/check-pack.mjs
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));

const FORBIDDEN = [
  { re: /^library\/task-record\/[^/]+\//, why: 'runtime task records are per-workspace data' },
  { re: /^tmp\//, why: 'scratch directory' },
  { re: /\.log$/, why: 'runtime log' },
  { re: /^node_modules\//, why: 'installed dependencies' },
];

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(path));
    else out.push(path);
  }
  return out;
}

const problems = [];
const shipped = [];
for (const entry of pkg.files ?? []) {
  const abs = join(ROOT, entry);
  let info;
  try { info = await stat(abs); } catch { problems.push({ path: entry, why: 'listed in files but missing on disk' }); continue; }
  const paths = info.isDirectory()
    ? (await walk(abs)).map(path => relative(ROOT, path).split(sep).join('/'))
    : [entry];
  for (const rel of paths) {
    shipped.push(rel);
    for (const rule of FORBIDDEN) {
      if (rule.re.test(rel)) problems.push({ path: rel, why: rule.why });
    }
  }
}

if (!shipped.includes('src/plugin.js')) problems.push({ path: 'src/plugin.js', why: 'entrypoint not in files list' });

if (problems.length) {
  console.error('Package would ship workspace data:');
  for (const p of problems) console.error(`  ${p.path}: ${p.why}`);
  console.error('\nExclude these paths (files field) or delete them before packing.');
  process.exit(1);
}
console.log(`Pack contents OK (${shipped.length} files, no workspace data).`);

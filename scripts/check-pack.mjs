#!/usr/bin/env node
/**
 * Fail `npm pack` before it ships workspace data.
 *
 * `files` is a whitelist, but it whitelists whole directories that also hold
 * runtime state (task records, talent templates, staging drafts, catalog
 * artifacts for non-ASCII ids). Those are created by normal use, so a pack
 * must be checked rather than assumed. Run: node scripts/check-pack.mjs
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(await readFile(join(ROOT, 'package.json'), 'utf8'));

// Never discover approved examples from the working tree: normal use can add
// private assets, new versions and arbitrary files inside a published version.
const examples = new Set(['library/README.md', 'library/task-record/README.md']);
for (const version of [
  'module/deep-team/2', 'module/document-qa/2', 'module/inspector/1',
  'module/supervised-team/3', 'module/validate-with-loaded-skill/2',
  'skill/sum-check/1', 'skill/sum-inverse-check/1',
  'document/slot-agents-test-brief/1', 'document/slot-agents-test-brief-alt/1',
  'document/slot-agents-test-brief/2', 'document/slot-agents-test-brief-alt/2',
]) {
  examples.add(`library/${version}/definition.json`);
  examples.add(`library/${version}/manifest.json`);
  if (version.startsWith('skill/')) examples.add(`library/${version}/bin/check.mjs`);
  if (version.startsWith('document/') && version.endsWith('/2')) examples.add(`library/${version}/document.md`);
}

const FORBIDDEN = [
  { re: /(^|\/)(tmp|node_modules|\.git|\.dsh|\.ssh)\//i, why: 'local workspace directory' },
  { re: /(^|\/)(\.env(?:\..*)?|\.npmrc|\.netrc|id_rsa|id_ed25519|credentials\.json)$/i, why: 'potential credentials' },
  { re: /\.(log|pem|key|p12|pfx|sqlite3?|db|bak|tgz)$/i, why: 'private or generated file' },
];

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(path));
    else if (entry.isFile()) out.push(path);
    else problems.push({ path: relative(ROOT, path), why: 'not a regular file' });
  }
  return out;
}

const problems = [];
const shipped = [];
for (const entry of pkg.files ?? []) {
  const parts = entry.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) {
    problems.push({ path: entry, why: 'expected a canonical relative path' });
    continue;
  }
  let abs = ROOT;
  let info;
  try {
    for (const part of parts) {
      abs = join(abs, part);
      info = await lstat(abs);
      if (info.isSymbolicLink()) break;
    }
  } catch { problems.push({ path: entry, why: 'listed in files but missing on disk' }); continue; }
  if (!info.isDirectory() && !info.isFile()) {
    problems.push({ path: entry, why: 'symlink or special file' });
    continue;
  }
  const paths = info.isDirectory()
    ? (await walk(abs)).map(path => relative(ROOT, path).split(sep).join('/'))
    : [entry];
  for (const rel of paths) {
    shipped.push(rel);
    if (/^library\//i.test(rel) && !examples.has(rel)) {
      problems.push({ path: rel, why: 'not an approved example file' });
    }
    for (const rule of FORBIDDEN) {
      if (rule.re.test(rel)) problems.push({ path: rel, why: rule.why });
    }
  }
}

if (!shipped.includes('src/plugin.js')) problems.push({ path: 'src/plugin.js', why: 'entrypoint not in files list' });

if (problems.length) {
  console.error('Package would ship workspace data:');
  for (const p of problems) console.error(`  ${p.path}: ${p.why}`);
  console.error('\nReview the files list and pack from a clean checkout.');
  process.exit(1);
}
console.log(`Pack contents OK (${shipped.length} files checked against path rules).`);

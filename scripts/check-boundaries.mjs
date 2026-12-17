#!/usr/bin/env node
/**
 * Executable form of the dependency direction documented in
 * docs/slot-agents/core/ARCHITECTURE.md.
 *
 * The rule is a layer DAG: a module may only import from layers below it, or
 * from the same layer. Anything under `scripts/` is a CLI entrypoint and must
 * never be imported by `src/`. Tests may import src, never the reverse.
 *
 * Known violations are listed explicitly and must shrink; adding a new edge
 * that is not in the list fails. Run: node scripts/check-boundaries.mjs
 */
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const SRC = join(ROOT, 'src');

/** Directed edges the architecture allows (importer -> imported). */
const ALLOWED = {
  core: [],
  store: ['core'],
  slots: ['core', 'store'],
  module: ['core', 'store'],
  runtime: ['core', 'store', 'slots', 'module'],
  dashboard: ['core', 'store', 'slots', 'module', 'runtime'],
};
/** src/plugin.js is the composition root: it may wire every layer. */
const ROOT_MODULES = new Set(['plugin.js', 'index.js']);

/**
 * Violations that predate this check. Each entry documents why the edge exists
 * and what has to happen before it can be removed. Keep this list shrinking.
 */
const KNOWN = [];

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_RE = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
const DYNAMIC_RE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walk(path));
    else if (entry.name.endsWith('.js')) out.push(path);
  }
  return out;
}

function layerOf(absPath) {
  const rel = relative(SRC, absPath);
  if (!rel.startsWith('..')) {
    const [head] = rel.split(sep);
    if (ROOT_MODULES.has(rel)) return 'root';
    return Object.hasOwn(ALLOWED, head) ? head : undefined;
  }
  const repoRel = relative(ROOT, absPath).split(sep);
  return repoRel[0];
}

function importsOf(text) {
  const found = new Set();
  for (const re of [IMPORT_RE, SIDE_EFFECT_RE, DYNAMIC_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) found.add(match[1]);
  }
  return found;
}

function isKnown(from, to, file) {
  return KNOWN.some(entry => entry.from === from && entry.to === to
    && (entry.file === undefined || file.endsWith(entry.file)));
}

const violations = [];
const seenKnown = new Set();
for (const file of await walk(SRC)) {
  const from = layerOf(file);
  if (!from) continue;
  const text = await readFile(file, 'utf8');
  for (const spec of importsOf(text)) {
    if (!spec.startsWith('.')) continue;
    const target = resolve(dirname(file), spec);
    const to = layerOf(target);
    if (!to) continue;
    // Runtime services consume injected capabilities, never their assembler.
    if (from === 'runtime' && target === join(SRC, 'runtime', 'module-runtime.js')) {
      violations.push({ from, to, file: relative(ROOT, file), target: relative(ROOT, target) });
      continue;
    }
    if (to === from) continue;
    if (from === 'root' || ALLOWED[from]?.includes(to)) continue;
    const rel = relative(ROOT, file);
    if (isKnown(from, to, rel)) { seenKnown.add(`${from}->${to}`); continue; }
    violations.push({ from, to, file: rel, spec, target: relative(ROOT, target) });
  }
}

if (violations.length) {
  console.error('Dependency direction violations:');
  for (const v of violations) console.error(`  ${v.file} -> ${v.target}  (${v.from} -> ${v.to})`);
  console.error('\nFix the import, or add a documented entry to KNOWN in scripts/check-boundaries.mjs.');
  process.exit(1);
}

// Stale exceptions hide progress: a KNOWN entry that no longer matches means
// the edge was fixed and the line should be deleted.
const stale = KNOWN.filter(entry => !seenKnown.has(`${entry.from}->${entry.to}`));
if (stale.length) {
  console.error('Stale KNOWN entries (edge no longer exists, delete it):');
  for (const entry of stale) console.error(`  ${entry.from} -> ${entry.to}: ${entry.reason}`);
  process.exit(1);
}

console.log(`Dependency direction OK (${Object.keys(ALLOWED).length} layers, ${seenKnown.size} known exceptions).`);

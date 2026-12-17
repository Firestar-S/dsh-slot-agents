#!/usr/bin/env node
/**
 * Explicit operator cleanup for library/.trash. Never used by the model, the
 * dashboard, or Coordinator tools. Defaults to a dry run; permanent deletion
 * requires --yes.
 */
import { lstat, readdir, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve, sep } from 'node:path';

const KINDS = new Set(['module', 'skill', 'document']);
const args = process.argv.slice(2);
const command = args.shift();
const options = { dryRun: true, yes: false, library: null, ref: null, olderThan: null };
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === '--library') options.library = args[++i];
  else if (arg === '--ref') options.ref = args[++i];
  else if (arg === '--older-than') options.olderThan = args[++i];
  else if (arg === '--yes') options.yes = true;
  else if (arg === '--dry-run') options.dryRun = true;
  else if (arg === '--help' || arg === '-h') options.help = true;
  else throw new Error(`Unknown argument: ${arg}`);
}
if (options.help || !['list', 'purge', 'empty'].includes(command)) {
  console.log(`Usage:
  node scripts/library-trash.mjs list  --library <abs>
  node scripts/library-trash.mjs purge --library <abs> --ref modules/id@rev [--yes]
  node scripts/library-trash.mjs purge --library <abs> --older-than 30d [--yes]
  node scripts/library-trash.mjs empty --library <abs> [--yes]

Without --yes, purge/empty only prints what would be removed.`);
  process.exit(options.help ? 0 : 2);
}
if (!options.library || !isAbsolute(options.library)) throw new Error('--library must be an absolute path');
const library = resolve(options.library);
const trash = join(library, '.trash');
const inside = path => path === trash || path.startsWith(trash + sep);
const safe = async path => {
  assert(inside(path), `refusing path outside trash: ${path}`);
  const info = await lstat(path);
  assert(!info.isSymbolicLink(), `refusing symlink: ${path}`);
  return info;
};
function assert(condition, message) { if (!condition) throw new Error(message); }
function age(value) {
  const match = String(value).match(/^(\d+)([dhm])$/);
  assert(match, '--older-than must look like 30d, 12h or 60m');
  return Number(match[1]) * { d: 86400000, h: 3600000, m: 60000 }[match[2]];
}
function parseRef(ref) {
  const match = String(ref).match(/^(modules|skills|documents)\/(.+)@(\d+)$/);
  assert(match, '--ref must look like modules/id@revision');
  return { kind: match[1], id: match[2], revision: Number(match[3]) };
}

async function entries() {
  let categories;
  try { categories = await readdir(trash, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  const out = [];
  for (const category of categories) {
    if (!category.isDirectory() || !KINDS.has(category.name)) continue;
    const categoryPath = join(trash, category.name);
    for (const id of await readdir(categoryPath, { withFileTypes: true })) {
      if (!id.isDirectory()) continue;
      const idPath = join(categoryPath, id.name);
      for (const name of (await readdir(idPath)).sort()) {
        if (!name.endsWith('.json')) continue;
        const metaPath = join(idPath, name);
        let meta;
        try { meta = JSON.parse(await readFile(metaPath, 'utf8')); }
        catch { continue; }
        if (meta?.format !== 'slot-agents/trash' || !inside(meta.trashPath ?? '')) continue;
        const info = await lstat(meta.trashPath).catch(() => null);
        out.push({ meta, metaPath, trashPath: meta.trashPath, size: info?.isDirectory() ? null : info?.size ?? 0 });
      }
    }
  }
  return out;
}
async function removeEntry(entry, dryRun) {
  await safe(entry.trashPath);
  await safe(entry.metaPath);
  console.log(`${dryRun ? 'would remove' : 'removing'} ${entry.meta.kind}/${entry.meta.id}@${entry.meta.revision} (${entry.meta.deletedAt})`);
  if (dryRun) return;
  await rm(entry.trashPath, { recursive: true, force: false });
  await rm(entry.metaPath, { force: false });
}

const all = await entries();
if (command === 'list') {
  for (const entry of all) console.log(`${entry.meta.kind}/${entry.meta.id}@${entry.meta.revision}  deletedAt=${entry.meta.deletedAt}  reason=${entry.meta.reason || ''}  ${entry.trashPath}`);
  console.log(`${all.length} trash entr${all.length === 1 ? 'y' : 'ies'}`);
} else if (command === 'empty') {
  assert(all.length, 'trash is empty');
  for (const entry of all) await removeEntry(entry, !options.yes);
  if (options.yes) console.log(`removed ${all.length} trash entries`);
} else {
  assert(options.ref || options.olderThan, 'purge needs --ref or --older-than; use empty for everything');
  const ref = options.ref ? parseRef(options.ref) : null;
  const cutoff = options.olderThan ? Date.now() - age(options.olderThan) : null;
  const selected = all.filter(entry => (!ref || (entry.meta.kind === ref.kind && entry.meta.id === ref.id && entry.meta.revision === ref.revision))
    && (!cutoff || Number(entry.meta.deletedAt ?? 0) <= cutoff));
  assert(selected.length, 'no matching trash entries');
  for (const entry of selected) await removeEntry(entry, !options.yes);
  if (options.yes) console.log(`removed ${selected.length} trash entries`);
}

#!/usr/bin/env node
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { AssetLibrary, normalizeDocumentSpec } from '../src/module/assets.js';
import { rawHash } from '../src/store/crypto.js';
import { safeSegment } from '../src/store/files.js';

const usage = `node scripts/document.mjs
  import FILE LIBRARY ID [--title TITLE] [--description TEXT] [--tag TAG]... [--apply]
  list LIBRARY
  export LIBRARY ID REVISION HASH FILE`;
const exact = ({ id, revision, hash }) => ({ id, revision, hash });

function library(path) {
  const root = resolve(path);
  return new AssetLibrary({ workspace: dirname(root), root });
}

async function importDocument([file, root, id, ...args]) {
  const { values } = parseArgs({ args, options: {
    title: { type: 'string' }, description: { type: 'string' },
    tag: { type: 'string', multiple: true }, apply: { type: 'boolean' },
  } });
  safeSegment(id, 'package id');
  if (!(await lstat(file)).isFile()) throw new Error(`Not a regular file: ${file}`);
  const bytes = await readFile(file);
  // Keep an initial UTF-8 BOM in the text, rather than silently stripping it.
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const body = normalizeDocumentSpec({ format: 'slot-agents/document', version: 1, id,
    title: values.title ?? id, description: values.description ?? '', tags: values.tag ?? [], text });
  if (!values.apply) return { apply: false, library: resolve(root), id, title: body.title,
    description: body.description, tags: body.tags, bytes: bytes.length, textDigest: rawHash(bytes) };
  return exact(await library(root).put('documents', body));
}

async function exportDocument([root, id, revision, hash, file]) {
  if (!/^[1-9][0-9]*$/.test(revision)) throw new Error(usage);
  const entry = await library(root).resolve('documents', { id, revision: Number(revision), hash });
  // Even creating a new file inside a published package would break its integrity.
  const parent = relative(await realpath(root), await realpath(dirname(resolve(file))));
  if (!isAbsolute(parent) && parent !== '..' && !parent.startsWith(`..${sep}`)) {
    throw new Error('Export to a file outside the library');
  }
  await writeFile(resolve(file), entry.body.text, { flag: 'wx' });
  return { ...exact(entry), file: resolve(file) };
}

export async function main([command, ...args]) {
  if (!command || command === '--help') return { usage };
  if (args.some(arg => !arg)) throw new Error(usage);
  if (command === 'import' && args.length >= 3 && !args.slice(0, 3).some(arg => arg.startsWith('-'))) {
    return importDocument(args);
  }
  if (command === 'export' && args.length === 5 && !args.some(arg => arg.startsWith('-'))) return exportDocument(args);
  if (command === 'list' && args.length === 1 && !args[0].startsWith('-')) {
    const { entries, errors, coverage } = await library(args[0]).list('documents');
    return { entries: entries.map(entry => ({ ...exact(entry), title: entry.body.title })), errors, coverage };
  }
  throw new Error(usage);
}

if (import.meta.main) {
  try {
    const result = await main(process.argv.slice(2));
    if (result.coverage?.complete === false) process.exitCode = 1;
    console.log(JSON.stringify(result, null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}

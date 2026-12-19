#!/usr/bin/env node
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { AssetLibrary, normalizeToolSpec } from '../src/module/assets.js';
import { materializePackageTools } from '../src/module/tools.js';
import { assertSafeRelativePath } from '../src/store/path-guard.js';
import { rawHash } from '../src/store/crypto.js';

const usage = `node scripts/tool.mjs
  init DIR ID
  validate DIR
  publish DIR LIBRARY [--apply]
  list LIBRARY
  test LIBRARY ID REVISION HASH JSON --execute-trusted-code`;

function library(path) {
  const root = resolve(path);
  return new AssetLibrary({ workspace: dirname(root), root });
}
const exact = ({ id, revision, hash }) => ({ id, revision, hash });

async function init(dir, id) {
  const body = normalizeToolSpec({
    format: 'slot-agents/tool', version: 1, id, title: '字符计数', description: '计算文本的 Unicode 码点数',
    entry: 'bin/count.mjs', timeoutMs: 5000,
    inputSchema: { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false },
    outputSchema: { type: 'object', required: ['count'], properties: { count: { type: 'integer', minimum: 0 } }, additionalProperties: false },
  });
  // Refuse to merge into an existing directory, even one containing only a symlink.
  await mkdir(dir);
  await mkdir(join(dir, 'bin'));
  await writeFile(join(dir, 'definition.json'), JSON.stringify(body, null, 2) + '\n', { flag: 'wx' });
  await writeFile(join(dir, body.entry), `process.stdin.setEncoding('utf8');
let data = '';
for await (const chunk of process.stdin) data += chunk;
const { text } = JSON.parse(data);
process.stdout.write(JSON.stringify({ count: [...text].length }));
`, { flag: 'wx' });
  return { dir: resolve(dir), id };
}

async function source(dir, name) {
  assertSafeRelativePath(name);
  let path = resolve(dir);
  for (const part of name.split('/')) {
    if (!(await lstat(path)).isDirectory()) throw new Error(`Not a real directory: ${path}`);
    path = join(path, part);
  }
  if (!(await lstat(path)).isFile()) throw new Error(`Not a regular file: ${path}`);
  return readFile(path, 'utf8');
}

async function draft(dir) {
  const body = normalizeToolSpec(JSON.parse(await source(dir, 'definition.json')));
  if (!/\.[cm]?js$/.test(body.entry)) throw new Error('Expected a single Node.js entry file');
  const script = await source(dir, body.entry);
  if (!script.trim()) throw new Error('Empty tool entry');
  // Only the declared entry is packed. Never sweep unrelated files or secrets.
  return { body, files: { [body.entry]: script }, entryDigest: rawHash(Buffer.from(script)) };
}

async function main([command, ...args]) {
  if (!command || command === '--help') return { usage };
  if (command === 'init' && args.length === 2) return init(...args);
  if ((command === 'validate' && args.length === 1) ||
      (command === 'publish' && (args.length === 2 || (args.length === 3 && args[2] === '--apply')))) {
    const [dir, destination, flag] = args;
    if (destination?.startsWith('-')) throw new Error(usage);
    const { body, files, entryDigest } = await draft(dir);
    if (!flag) return { apply: false, body, entryDigest, library: destination && resolve(destination) };
    return exact(await library(destination).put('tools', body, { files }));
  }
  if (command === 'list' && args.length === 1) {
    const { entries, errors, coverage } = await library(args[0]).list('tools');
    if (!coverage.complete) process.exitCode = 1;
    return { entries: entries.map(entry => ({ ...exact(entry), title: entry.body.title })), errors, coverage };
  }
  if (command === 'test' && args.length === 6 && args[5] === '--execute-trusted-code') {
    const [destination, id, revision, hash, json] = args;
    const entry = await library(destination).resolve('tools', { id, revision: Number(revision), hash });
    const [tool] = await materializePackageTools(entry, { alias: 'cli', authorize: () => true });
    return { ...exact(entry), result: await tool.execute(JSON.parse(json)) };
  }
  throw new Error(usage);
}

try { console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2)); }
catch (error) { console.error(error.message); process.exitCode = 1; }

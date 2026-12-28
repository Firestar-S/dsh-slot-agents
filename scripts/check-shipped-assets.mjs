#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AssetLibrary } from '../src/module/assets.js';

// Only open the revisions explicitly included in this release. In particular,
// never enumerate an author's workspace, re-sign assets, or run their tools.
const workspace = resolve(import.meta.dirname, '..');
const library = new AssetLibrary({ workspace });
const pkg = JSON.parse(await readFile(resolve(workspace, 'package.json'), 'utf8'));
let count = 0;
for (const path of pkg.files) {
  const match = /^library\/(module|document|skill)\/([^/]+)\/(\d+)$/.exec(path);
  if (!match) continue;
  const [, kind, id, revision] = match;
  const entry = await library.get(`${kind}s`, id, Number(revision), { withAttachments: true });
  if (kind === 'module') await library.compile({ id, revision: entry.revision, hash: entry.hash });
  count++;
}
if (!count) throw new Error('No shipped example revisions found');
console.log(`Verified ${count} shipped example revisions.`);

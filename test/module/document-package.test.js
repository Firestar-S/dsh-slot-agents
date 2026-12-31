import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempWorkspace } from '../support/temp.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { sha256 } from '../../src/store/canonical.js';
import { rawHash } from '../../src/store/crypto.js';

const doc = { format: 'slot-agents/document', version: 1, id: 'notes', text: '\uFEFF# 原文 📝\r\n\n末尾  ' };
const json = async path => JSON.parse(await readFile(path, 'utf8'));

test('document v2 stores just one Markdown body, separate from inherited attachments', async () => {
  const lib = new AssetLibrary({ workspace: await tempWorkspace('document-') });
  const files = { 'assets/note.txt': 'attachment' };
  const entry = await lib.put('documents', doc, { files });
  const dir = entry.packageRoot;
  const definition = await json(join(dir, 'definition.json'));
  const manifest = await json(join(dir, 'manifest.json'));
  assert.equal(definition.version, 2);
  assert.equal(definition.entry, 'document.md');
  assert.ok(!Object.hasOwn(definition, 'text'));
  assert.equal(await readFile(join(dir, definition.entry), 'utf8'), doc.text);
  assert.equal(manifest.files['document.md'], rawHash(Buffer.from(doc.text)));
  const resolved = await lib.get('documents', doc.id, 1, { withAttachments: true });
  assert.deepEqual(resolved.body, entry.body);
  assert.deepEqual([...resolved.attachments.keys()], Object.keys(files));
  assert.equal((await lib.put('documents', doc, { files })).hash, entry.hash);
  await assert.rejects(lib.put('documents', doc, { files: { 'DOCUMENT.MD': 'other' } }), /Reserved/);
  await assert.rejects(lib.put('documents', { ...doc, text: '\ud800' }), /UTF-8/);
  await writeFile(join(dir, 'document.md'), 'changed');
  await assert.rejects(lib.latest('documents', doc.id), /SHA-256 mismatch/);
  assert.equal((await lib.list('documents')).coverage.complete, false);
});

test('even a self-consistent manifest cannot redirect the body, supply duplicate text or decode invalid bytes', async () => {
  const lib = new AssetLibrary({ workspace: await tempWorkspace('document-invalid-') });
  const { packageRoot } = await lib.put('documents', doc);
  const path = join(packageRoot, 'manifest.json');
  const { digest, ...payload } = await json(path);
  const definition = await json(join(packageRoot, 'definition.json'));
  for (const [override, bytes] of [[{ entry: '../outside.md' }, Buffer.alloc(0)], [{ text: 'extra' }, Buffer.alloc(0)], [{}, Buffer.from([255])]]) {
    const meta = Buffer.from(JSON.stringify({ ...definition, ...override }));
    await writeFile(join(packageRoot, 'definition.json'), meta);
    await writeFile(join(packageRoot, 'document.md'), bytes);
    payload.files = { 'definition.json': rawHash(meta), 'document.md': rawHash(bytes) };
    await writeFile(path, JSON.stringify({ ...payload, digest: sha256(payload) }));
    await assert.rejects(lib.latest('documents', doc.id), /Invalid document v2|Invalid UTF-8/);
  }
});

test('the shipped v1 pin and new v2 example resolve to the same logical document', async () => {
  const lib = new AssetLibrary({ workspace: fileURLToPath(new URL('../../', import.meta.url)) });
  const id = 'slot-agents-test-brief';
  const old = await lib.resolve('documents', { id, revision: 1, hash: 'd7bb3848c847b8e451042af6c1a59d28f969c3990830c1b5563108551c338aa5' });
  const current = await lib.get('documents', id, 2);
  assert.deepEqual(current.body, old.body);
  assert.notEqual(current.hash, old.hash);
});

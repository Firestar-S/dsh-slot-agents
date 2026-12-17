import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AssetLibrary } from '../../src/module/assets.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { ModuleDiscovery } from '../../src/module/discovery.js';
import { canonical } from '../../src/store/canonical.js';

const refOf = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'discovery-test-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'discovery-test-')), true);
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const library = new AssetLibrary({ workspace });
  return { workspace, library, discovery: new ModuleDiscovery(library) };
}
const document = (id, text, extra = {}) => ({ format: 'slot-agents/document', version: 1, id, text, ...extra });
const skill = id => ({ format: 'slot-agents/skill', version: 1, id, context: 'No execution required', tools: {} });

test('native module cards describe interfaces and exact identity, not unrestricted full content', async (t) => {
  const { library, discovery } = await fixture(t);
  const entry = await library.put('modules', createSupervisedModuleSpec({ id: 'module-one' }));
  const result = await discovery.query({ kind: 'modules', query: 'module-one' });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.coverage.complete, true);
  assert.equal(result.cards.length, 1);
  assert.deepEqual(refOf(result.cards[0]), refOf(entry));
  assert.equal(result.cards[0].entry, 'supervisor');
  assert.deepEqual(Object.keys(result.cards[0].positions).sort(), ['provisioner', 'reviewer', 'supervisor', 'worker']);
  assert.equal(result.sources[0].readComplete, false);
  assert.equal(Object.hasOwn(result.sources[0], 'content'), false);
  assert.throws(() => discovery.report({ receiptId: result.receiptId, status: 'found', refs: [refOf(entry)] }), /complete reads/);
});

test('metadata supports all retained native kinds without executing or creating anything', async (t) => {
  const { library, discovery } = await fixture(t);
  const entries = {
    skills: await library.put('skills', skill('skill-one')),
    documents: await library.put('documents', document('doc-one', '😀hello')),
  };
  for (const [kind, entry] of Object.entries(entries)) {
    const result = await discovery.query({ kind });
    assert.deepEqual(refOf(result.cards[0]), refOf(entry));
    assert.equal(result.cards[0].context, undefined);
    assert.equal(result.cards[0].text, undefined);
    if (kind === 'skills') assert.deepEqual(result.cards[0].tools, []);
    if (kind === 'documents') assert.equal(result.cards[0].characters, 6);
  }
});

test('exact ids are independent OR recall and latest replaces old revisions without fallback', async (t) => {
  const { library, discovery } = await fixture(t);
  await library.put('documents', document('first', 'old', { title: 'matching title' }));
  const newest = await library.put('documents', document('first', 'new', { title: 'matching title' }));
  const second = await library.put('documents', document('second', 'other', { title: 'unrelated' }));
  await library.put('documents', document('third', 'not selected'));
  const result = await discovery.query({ kind: 'documents', query: 'matching', ids: ['second', 'second'] });
  assert.deepEqual(result.cards.map(refOf), [refOf(newest), refOf(second)]);
  const exactOnly = await discovery.query({ kind: 'documents', ids: ['second'] });
  assert.deepEqual(exactOnly.cards.map(refOf), [refOf(second)]);
  await writeFile(join(newest.packageRoot, 'definition.json'), '{}');
  const corrupt = await discovery.query({ kind: 'documents', ids: ['first'] });
  assert.deepEqual(corrupt.cards, []);
  assert.equal(corrupt.status, 'incomplete');
  assert.equal(corrupt.coverage.complete, false);
  assert.equal(corrupt.errors.some(error => error.id === 'first'), true);
  assert.throws(() => discovery.report({ receiptId: corrupt.receiptId, status: 'not_found' }), /complete coverage/);
});

test('clean absence permits not_found; unrelated corrupt packages make absence incomplete', async (t) => {
  const { library, discovery } = await fixture(t);
  const empty = await discovery.query({ kind: 'documents', ids: ['missing'] });
  assert.equal(empty.status, 'not_found');
  assert.equal(discovery.report({ receiptId: empty.receiptId, status: 'not_found' }).status, 'not_found');
  const bad = await library.put('documents', document('corrupt', 'body'));
  await writeFile(join(bad.packageRoot, 'manifest.json'), 'not JSON');
  const incomplete = await discovery.query({ kind: 'documents', query: 'no match' });
  assert.equal(incomplete.status, 'incomplete');
  assert.equal(incomplete.cards.length, 0);
  assert.equal(incomplete.coverage.complete, false);
  assert.throws(() => discovery.report({ receiptId: incomplete.receiptId, status: 'not_found' }), /complete coverage/);
  assert.equal(discovery.report({ receiptId: incomplete.receiptId, status: 'incomplete' }).status, 'incomplete');
});

test('Unicode pagination tracks complete-read intervals, including out of order and overlaps', async (t) => {
  const { library, discovery } = await fixture(t);
  const entry = await library.put('documents', document('unicode', 'hello 😀 文 '.repeat(30)));
  const ref = refOf(entry);
  const result = await discovery.query({ kind: 'documents', ids: [entry.id] });
  const content = Array.from(canonical(entry.body));
  const tail = await discovery.read({ receiptId: result.receiptId, ref, offset: 30, limit: 8000 });
  assert.equal(tail.content, content.slice(30).join(''));
  assert.equal(tail.nextOffset, null);
  assert.equal(tail.complete, false);
  const head = await discovery.read({ receiptId: result.receiptId, ref, offset: 0, limit: 20 });
  assert.equal(head.content, content.slice(0, 20).join(''));
  assert.equal(head.nextOffset, 20);
  assert.equal(head.complete, false);
  await discovery.read({ receiptId: result.receiptId, ref, offset: 10, limit: 25 });
  const receipt = discovery.receipt(result.receiptId);
  assert.equal(receipt.status, 'found');
  assert.equal(receipt.sources[0].readComplete, true);
  assert.deepEqual(receipt.sources[0].ranges, [[0, content.length]]);
  const reported = discovery.report({ receiptId: result.receiptId, status: 'found', refs: [ref] });
  assert.equal(reported.status, 'found');
  assert.deepEqual(reported.report.refs, [ref]);
  assert.throws(() => discovery.report({ receiptId: result.receiptId, status: 'not_found' }), /no discovered candidates/);
});

test('direct exact read never resolves latest; validates digest, pagination and receipt source scope', async (t) => {
  const { library, discovery } = await fixture(t);
  const old = await library.put('documents', document('historical', 'old'));
  const newest = await library.put('documents', document('historical', 'new'));
  const read = await discovery.read({ kind: 'documents', ref: refOf(old), limit: 8000 });
  assert.equal(read.content, canonical(old.body));
  assert.equal(read.complete, true);
  const receipt = discovery.receipt(read.receiptId);
  assert.equal(receipt.coverage.scope, 'exact-reference');
  assert.deepEqual(receipt.cards.map(refOf), [refOf(old)]);
  await assert.rejects(discovery.read({ receiptId: read.receiptId, ref: refOf(newest) }), /not discovered/);
  await assert.rejects(discovery.read({ receiptId: read.receiptId, kind: 'skills', ref: refOf(old) }), /kind mismatch/);
  await assert.rejects(discovery.read({ kind: 'documents', ref: { ...refOf(old), hash: '0'.repeat(64) } }), /digest mismatch/);
  for (const options of [{ offset: -1 }, { offset: 0.5 }, { limit: 0 }, { limit: 8001 }]) await assert.rejects(discovery.read({ kind: 'documents', ref: refOf(old), ...options }));
  const beyond = await discovery.read({ kind: 'documents', ref: refOf(old), offset: 99999 });
  assert.equal(beyond.content, '');
  assert.equal(beyond.complete, false);
});

test('failed re-verification revokes complete-read claim and preserves failure receipt', async (t) => {
  const { library, discovery } = await fixture(t);
  const entry = await library.put('skills', skill('source'));
  const first = await discovery.read({ kind: 'skills', ref: refOf(entry) });
  assert.equal(discovery.report({ receiptId: first.receiptId, status: 'found', refs: [refOf(entry)] }).status, 'found');
  await writeFile(join(entry.packageRoot, 'definition.json'), '{}');
  try {
    await discovery.read({ receiptId: first.receiptId, ref: refOf(entry) });
    assert.fail('expected corrupt source rejection');
  } catch (error) { assert.equal(error.receiptId, first.receiptId); }
  const failed = discovery.receipt(first.receiptId);
  assert.equal(failed.sources[0].readComplete, false);
  assert.equal(failed.coverage.complete, false);
  assert.equal(failed.status, 'incomplete');
  assert.throws(() => discovery.report({ receiptId: first.receiptId, status: 'found', refs: [refOf(entry)] }), /complete reads/);
});

test('validated reports require actual cited evidence and returned snapshots are detached', async (t) => {
  const { library, discovery } = await fixture(t);
  const entry = await library.put('documents', document('valid', 'body'));
  const result = await discovery.query({ kind: 'documents' });
  result.coverage.complete = false;
  result.sources[0].readComplete = true;
  result.cards.length = 0;
  assert.equal(discovery.receipt(result.receiptId).coverage.complete, true);
  assert.equal(discovery.receipt(result.receiptId).sources[0].readComplete, false);
  assert.equal(discovery.receipt(result.receiptId).cards.length, 1);
  assert.throws(() => discovery.report({ receiptId: result.receiptId, status: 'found', refs: [] }), /cite exact/);
  assert.throws(() => discovery.report({ receiptId: result.receiptId, status: 'found', refs: [refOf(entry), refOf(entry)] }), /Duplicate/);
  assert.throws(() => discovery.report({ receiptId: result.receiptId, status: 'incomplete', refs: [refOf(entry)] }), /must not claim/);
  assert.throws(() => discovery.report({ receiptId: result.receiptId, status: 'maybe' }), /Invalid/);
  assert.throws(() => discovery.receipt('forged'), /Unknown/);
});

test('listing failures create incomplete receipts rather than invented absence', async () => {
  const library = { list: async () => { throw new Error('unreadable library'); }, search: async () => { throw new Error('unreadable library'); }, get() {}, latest() {} };
  const discovery = new ModuleDiscovery(library);
  const result = await discovery.query({ kind: 'modules' });
  assert.equal(result.status, 'incomplete');
  assert.equal(result.coverage.complete, false);
  assert.equal(result.errors[0].message, 'unreadable library');
  await assert.rejects(discovery.query({ kind: 'workflows' }), /Unknown/);
  await assert.rejects(discovery.query({ kind: 'modules', ids: [''] }), /ids/);
});

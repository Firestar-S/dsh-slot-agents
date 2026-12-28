import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, access, rm, readFile, writeFile } from 'node:fs/promises';
import { LayeredLibrary } from '../../src/module/layered-library.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModuleAuthoring } from '../../src/module/authoring.js';
import { ModuleDiscovery } from '../../src/module/discovery.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const ref = id => ({ id, revision: 1, hash: 'a'.repeat(64) });
const workspaces = [];
after(async () => { for (const workspace of workspaces) await rm(workspace, { recursive: true, force: true }); });
async function fixture(options = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'native-authoring-')), library = new AssetLibrary({ workspace }), record = {};
  workspaces.push(workspace);
  return { workspace, library, record, author: new ModuleAuthoring(record, library, options) };
}
const document = id => ({ format: 'slot-agents/document', version: 1, id, text: 'Document text' });
const tool = entry => ({ description: 'Echo JSON', entry, inputSchema: { type: 'object' }, outputSchema: { type: 'object' } });
const skill = (id, tools = {}) => ({ format: 'slot-agents/skill', version: 1, id, context: 'Skill context', tools });

test('standalone tools: review exact source before publishing and referring from a module', async () => {
  const approval = {};
  const { author, library } = await fixture({ authorizePublish: request => request.approval === approval });
  const body = { format: 'slot-agents/tool', version: 1, id: 'echo', ...tool('bin/echo.mjs') };
  const missing = author.draft('tools', body);
  assert.equal((await author.preview(missing.id)).valid, false);
  const draft = author.draft('tools', body, { 'bin/echo.mjs': 'throw Error("not for preview")' });
  const preview = await author.preview(draft.id);
  assert.equal(preview.valid, true);
  assert.equal(preview.authoredCodeExecuted, false);
  const request = { approvedBy: 'user', expectedHash: preview.contentHash };
  await assert.rejects(author.publish(draft.id, request), /denied/);
  const published = await author.publish(draft.id, { ...request, approval });
  const discovery = new ModuleDiscovery(library);
  const receipt = await discovery.query({ kind: 'tools', query: 'echo' });
  assert.deepEqual(receipt.cards.map(exact), [exact(published)]);
  await discovery.read({ receiptId: receipt.receiptId, kind: 'tools', ref: exact(published) });
  const module = createSupervisedModuleSpec({ id: 'with-tools', tools: { allow: ['echo'], deny: [] } });
  module.tools = { echo: { source: 'library', ref: exact(published) } };
  const check = await author.preview(author.draft('modules', module).id);
  assert.equal(check.valid, true, JSON.stringify(check));
  module.tools.echo.ref.hash = 'b'.repeat(64);
  assert.equal((await author.preview(author.draft('modules', module).id)).valid, false);
});

test('all native asset drafts normalize into record but stay absent from published catalog', async () => {
  const h = await fixture();
  const drafts = [h.author.draft('modules', createSupervisedModuleSpec({ id: 'module' })), h.author.draft('skills', skill('skill')), h.author.draft('documents', document('document'))];
  assert.equal(h.record.assetDrafts.length, 3);
  for (const draft of drafts) {
    assert.equal(draft.contentHash.length, 64);
    assert.equal((await h.library.list(draft.kind)).entries.length, 0);
    const preview = await h.author.preview(draft.id);
    assert.equal(preview.valid, true); assert.equal(preview.authoredCodeExecuted, false); assert.equal(preview.approvalRequired, true);
    assert.equal(preview.contentHash, draft.contentHash);
  }
  assert.throws(() => h.author.draft('workflows', {}), /Unknown native/);
  assert.throws(() => h.author.draft('modules', { format: 'dsh/slot-agents-flow', version: 1 }), /unknown field|format\/version/);
});

test('draft edits create immutable revisions and detached snapshots detect persisted mutation', async () => {
  const h = await fixture();
  const first = h.author.draft('documents', document('notes'));
  first.definition.text = 'mutated returned snapshot';
  assert.equal(h.author.get(first.id).definition.text, 'Document text');
  const second = h.author.draft('documents', { ...document('notes'), text: 'Second draft' }, {}, { replaces: first.id });
  assert.notEqual(first.id, second.id); assert.notEqual(first.contentHash, second.contentHash);
  assert.equal(h.author.get(first.id).definition.text, 'Document text');
  assert.equal(second.replaces, first.id);
  assert.throws(() => h.author.draft('skills', skill('notes'), {}, { replaces: first.id }), /identity mismatch/);
  h.record.assetDrafts[0].definition.text = 'persisted tampering';
  assert.throws(() => h.author.get(first.id), /hash mismatch/);
});

test('discard updates the stored pending draft and persists its audit reason', async () => {
  const h = await fixture();
  const draft = h.author.draft('documents', document('discard-me'));
  const discarded = h.author.discard(draft.id, { reason: 'Wrong draft' });
  assert.equal(discarded.status, 'discarded');
  const stored = h.author.get(draft.id);
  assert.equal(stored.status, 'discarded');
  assert.equal(stored.discardReason, 'Wrong draft');
  assert.equal(h.record.assetDrafts.find(item => item.id === draft.id).status, 'discarded');
  assert.equal(h.author.discard(draft.id, { reason: 'Again' }).discardReason, 'Wrong draft');
  assert.equal(h.author.get(draft.id).discardReason, 'Wrong draft');
});

test('preview reports exact-reference resolution failures instead of publishing incomplete definitions', async () => {
  const h = await fixture({ authorizePublish: () => true });
  const definition = createSupervisedModuleSpec({ id: 'unresolved' }); definition.positions.worker.skills = [ref('missing')];
  const draft = h.author.draft('modules', definition), preview = await h.author.preview(draft.id);
  assert.equal(preview.valid, false);
  assert.ok(preview.unresolvedReferences.some(item => item.ref.id === 'missing'));
  await assert.rejects(h.author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash }), /unresolved contracts/);
  assert.equal((await h.library.list('modules')).entries.length, 0);
});


test('tool entry bytes and bounded schemas must be present; dangerous scripts are never evaluated', async () => {
  const h = await fixture({ authorizePublish: () => true }), marker = join(h.workspace, 'must-not-exist');
  const script = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'executed'); process.stdout.write('{}');`;
  const missing = h.author.draft('skills', skill('missing-entry', { echo: tool('echo.mjs') }));
  assert.match((await h.author.preview(missing.id)).errors[0].message, /missing from draft files/);
  const invalid = h.author.draft('skills', skill('invalid-schema', { echo: { ...tool('echo.mjs'), outputSchema: { $ref: 'file:///never' } } }), { 'echo.mjs': script });
  assert.equal((await h.author.preview(invalid.id)).valid, false);
  const draft = h.author.draft('skills', skill('complete-entry', { echo: tool('echo.mjs') }), { 'echo.mjs': script });
  const preview = await h.author.preview(draft.id);
  assert.equal(preview.valid, true); assert.equal(preview.files[0].path, 'echo.mjs'); assert.equal(preview.files[0].sha256.length, 64);
  const published = await h.author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash });
  assert.equal(published.body.tools.echo.entry, 'echo.mjs');
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('draft files reject traversal, reserved paths, collisions and non-JSON executable data', async () => {
  const h = await fixture();
  for (const files of [{ '../escape': '' }, { '/absolute': '' }, { 'a\\b': '' }, { 'a:b': '' }, { 'definition.json': '' }, { 'manifest.json': '' }, { a: '', 'a/b': '' }, { file: 3 }]) assert.throws(() => h.author.draft('documents', document('safe'), files));
  let invoked = false; const files = {};
  Object.defineProperty(files, 'script', { enumerable: true, get() { invoked = true; return ''; } });
  assert.throws(() => h.author.draft('documents', document('safe'), files), /accessor/); assert.equal(invoked, false);
});

test('publication denies model-authored approver strings by default and requires exact content hash', async () => {
  const h = await fixture(), draft = h.author.draft('documents', document('approval'));
  await assert.rejects(h.author.publish(draft.id, { approvedBy: 'user', expectedHash: draft.contentHash, approval: { approved: true } }), /Host publication approval denied/);
  assert.equal(h.record.assetPublications.length, 0);
  const approved = await fixture({ authorizePublish: () => true }), ready = approved.author.draft('documents', document('approved'));
  await assert.rejects(approved.author.publish(ready.id, { approvedBy: 'user', expectedHash: 'f'.repeat(64) }), /expectedHash/);
  await assert.rejects(approved.author.publish(ready.id, { approvedBy: '', expectedHash: ready.contentHash }), /identity/);
  assert.equal((await approved.library.list('documents')).entries.length, 0);
});

test('a pending draft with a matching publication audit is repaired on load', async () => {
  const h = await fixture(), draft = h.author.draft('documents', document('repaired'));
  h.record.assetDrafts[0].status = 'pending';
  h.record.assetPublications.push({ draftId: draft.id, contentHash: draft.contentHash, kind: 'documents', ref: { id: 'repaired', revision: 1, hash: 'a'.repeat(64) }, approvedBy: 'host:user', publishedAt: 7 });
  const reloaded = new ModuleAuthoring(h.record, h.library);
  assert.equal(reloaded.get(draft.id).status, 'published');
  assert.equal(reloaded.get(draft.id).publishedAt, 7);
});

test('host capability approval is exact true, publishes immutable package and records exact audit', async () => {
  const token = {}, grants = new WeakSet([token]);
  const h = await fixture({ authorizePublish: request => grants.has(request.approval) });
  const draft = h.author.draft('documents', document('host-approved'));
  await assert.rejects(h.author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash, approval: {} }), /approval denied/);
  const result = await h.author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash, approval: token });
  assert.equal((await h.library.resolve('documents', exact(result))).body.text, 'Document text');
  assert.deepEqual(h.record.assetPublications[0].ref, exact(result));
  assert.equal(h.record.assetPublications[0].contentHash, draft.contentHash);
  assert.equal(h.author.get(draft.id).status, 'published', 'published draft is no longer pending');
  const weak = await fixture({ authorizePublish: () => ({ approved: true }) }), other = weak.author.draft('documents', document('not-true'));
  await assert.rejects(weak.author.publish(other.id, { approvedBy: 'host:user', expectedHash: other.contentHash }), /approval denied/);
});

test('base preview returns structural diff against exact pin, never silently inherits package files', async () => {
  const h = await fixture(), base = await h.library.put('documents', document('notes'), { files: { 'notes.txt': 'old attachment' } });
  const draft = h.author.draft('documents', { ...document('notes'), text: 'Edited notes' }, {}, { base: exact(base) });
  const preview = await h.author.preview(draft.id);
  assert.deepEqual(preview.diff, [{ op: 'replace', path: '/text', previous: 'Document text', value: 'Edited notes' }]);
  assert.equal(preview.baseFiles.available, true); assert.deepEqual(preview.files, []);
  assert.equal(preview.baseFiles.files[0].path, 'notes.txt');
  assert.equal(preview.valid, false); assert.equal(preview.fileDiff[0].op, 'remove');
  assert.throws(() => h.author.draft('documents', document('different'), {}, { base: exact(base) }), /Base package identity/);
});

test('incremental patches pin a verified shared base and preserve raw binary resources without exposing bytes', async () => {
  const shared = await fixture(), local = await fixture();
  const library = new LayeredLibrary({ workspace: local.workspace, globalLibrary: shared.library.store.root });
  const author = new ModuleAuthoring({}, library, { authorizePublish: () => true });
  const binary = Buffer.from([0, 255, 128, 65]);
  const base = await shared.library.put('documents', document('binary'), { files: { 'bin/img': binary } });
  const draft = await author.derivePatch('documents', { base: exact(base), patch: { title: 'Derived' } });
  assert.deepEqual(draft.files, {});
  const preview = await author.preview(draft.id);
  assert.equal(preview.valid, true); assert.deepEqual(preview.fileDiff, []);
  assert.equal(preview.files[0].bytes, binary.length);
  const result = await author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash });
  assert.deepEqual(await readFile(join(result.packageRoot, 'bin/img')), binary);
  assert.equal((await shared.library.latest('documents', 'binary')).hash, base.hash);
  assert.equal((await local.library.latest('documents', 'binary')).hash, result.hash);
});

test('missing base resources, stale heads and discarded approvals fail closed', async () => {
  const { library, author } = await fixture({ authorizePublish: () => true });
  const base = await library.put('documents', document('old'), { files: { 'a.txt': 'old' } });
  const input = { base: exact(base), patch: { title: 'Changed' } };
  const draft = await author.derivePatch('documents', input);
  const publish = () => author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash });
  await assert.rejects(author.derivePatch('documents', { ...input, patch: { id: 'other' } }), /cannot change/);
  await assert.rejects(author.derivePatch('documents', { ...input, patch: JSON.parse('{"__proto__":{}}') }), /Unsafe patch/);
  assert.equal((await author.preview(author.draft('documents', document('old')).id)).valid, false);
  const update = await library.put('documents', { ...document('old'), title: 'Newer' });
  await assert.rejects(publish(), /exact latest base/);
  await assert.rejects(library.put('documents', draft.definition, { expectedHead: base.hash }), /head changed/);
  assert.equal((await library.latest('documents', 'old')).hash, update.hash);
  await writeFile(join(base.packageRoot, 'a.txt'), 'tampered');
  const preview = await author.preview(draft.id);
  assert.equal(preview.baseFiles.available, false); assert.equal(preview.valid, false);
  await assert.rejects(publish(), /mismatch/);
  author.discard(draft.id);
  await assert.rejects(publish(), /pending/);
});

test('known-instance derivation preserves ports and clean structure but excludes sessions, calls and bindings', async () => {
  const h = await fixture(), definition = createSupervisedModuleSpec({ id: 'temporary' });
  definition.interface.inputs.scope = { type: 'string', binding: 'instance', required: true };
  const derived = h.author.deriveInstance({ module: definition, sessions: [{ transcript: 'private' }], bindings: { scope: 'secret' }, activeCallIds: ['call-secret'] }, { id: 'reusable', title: 'Reusable team' });
  assert.equal(derived.id, 'reusable'); assert.equal(derived.title, 'Reusable team'); assert.equal(derived.interface.inputs.scope.required, true);
  assert.equal(JSON.stringify(derived).includes('private'), false); assert.equal(JSON.stringify(derived).includes('secret'), false);
  assert.equal('calls' in derived, false); assert.equal('bindings' in derived, false);
});

test('bounded provenance is hashed with the draft, never published into the definition', async () => {
  const h = await fixture();
  const base = { kind: 'instance-definition', source: 'root-session', instanceId: 'instance-one' };
  const first = h.author.draft('modules', createSupervisedModuleSpec({ id: 'derived' }), {}, { provenance: base });
  const second = h.author.draft('modules', createSupervisedModuleSpec({ id: 'derived' }), {}, { provenance: { ...base, instanceId: 'instance-two' } });
  assert.notEqual(first.contentHash, second.contentHash, 'provenance is part of the exact draft content');
  assert.equal(h.author.get(first.id).provenance.instanceId, 'instance-one');
  const preview = await h.author.preview(first.id);
  assert.deepEqual(preview.provenance, base);
  assert.equal('provenance' in preview.definition, false, 'provenance never leaks into the published definition');
  for (const provenance of [{ kind: 'Bad Kind' }, { kind: 'ok', blob: 'x'.repeat(5000) }, 'text']) {
    assert.throws(() => h.author.draft('modules', createSupervisedModuleSpec({ id: 'other' }), {}, { provenance }), /provenance/);
  }
});

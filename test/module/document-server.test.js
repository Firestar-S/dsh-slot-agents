import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';
import { ModuleAuthoring } from '../../src/module/authoring.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

const definition = { format: 'slot-agents/document', version: 1, id: 'brief', title: '测试', description: '', tags: [], text: '# 测试\r\n正文\r\n' };
async function setup(t) {
  const prefix = join(tmpdir(), 'document-server-');
  const workspace = await mkdtemp(prefix);
  assert.ok(resolve(workspace) === workspace && workspace.startsWith(prefix));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const agent = { id: 'root', status: 'idle' }, ctx = { agents: new Map([[agent.id, agent]]) };
  const record = {}, library = new AssetLibrary({ workspace }), publicationApprovals = new WeakSet();
  const authoring = new ModuleAuthoring(record, library, { authorizePublish: ({ approval }) => publicationApprovals.has(approval) });
  const root = { id: agent.id, agent, coordinator: { id: agent.id, row: { agent } }, library, record, authoring };
  const runtime = { roots: new Map([[agent.id, root]]), root(id) { return this.roots.get(id); }, publicationApprovals,
    recordDraft: ModuleRuntime.prototype.recordDraft, publishApprovedAsset: ModuleRuntime.prototype.publishApprovedAsset,
    serial(id, fn) { assert.equal(id, agent.id); return fn(); }, async save() { this.saved = structuredClone(record); } };
  async function request(operation, args, principal = 'owner') {
    const post = ['document-draft', 'publish', 'discard'].includes(operation);
    const data = { rootId: agent.id, ...args };
    const req = Readable.from(post ? [Buffer.from(JSON.stringify(data))] : []);
    req.method = post ? 'POST' : 'GET'; req.headers = { 'content-type': 'application/json' };
    req.url = `/plugins/slot-agents/${operation}?${post ? '' : new URLSearchParams(data)}`;
    const res = { writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(raw); } };
    await moduleDashboardHandler(ctx, runtime, operation)(req, res, { principal: { kind: principal } });
    return res;
  }
  return { request, runtime, root, save: args => request('document-draft', { definition, ...args }) };
}

test('document routes pin exact reads, preserve attachments, and require human review for rewrites', async t => {
  const { root, request, save, runtime } = await setup(t);
  const { id, revision, hash } = await root.library.put('documents', definition, { files: { 'notes.txt': 'keep' } });
  const base = { id, revision, hash };
  assert.deepEqual((await request('document', base)).body, { definition, scope: 'workspace' });
  assert.equal((await request('document', { ...base, hash: '0'.repeat(64) })).status, 400);
  assert.equal((await request('document', { ...base, kind: 'tools' })).status, 400);
  assert.equal((await save()).status, 409);
  assert.equal((await save({ base: { ...base, revision: 2 } })).status, 409);
  const rewritten = { ...definition, text: '改写' };
  const result = await save({ definition: rewritten, base });
  assert.equal(result.status, 200, result.body.error);
  const { draftId } = result.body;
  assert.equal(runtime.saved.assetDraftOwners[draftId].ownerId, 'root');
  assert.equal(runtime.saved.assetPublications.length, 0);
  const { body: preview } = await request('draft', { draftId });
  assert.equal(preview.valid, true, JSON.stringify(preview.errors));
  const publish = { draftId, expectedHash: preview.contentHash };
  assert.equal((await request('publish', publish)).status, 400);
  const published = await request('publish', { ...publish, reviewedRisks: preview.reviewHash });
  assert.equal(published.status, 200, published.body.error);
  const latest = await root.library.get('documents', id, 2, { withAttachments: true });
  assert.deepEqual(latest.body, rewritten);
  assert.equal(latest.attachments.get('notes.txt').toString(), 'keep');
  assert.equal((await save({ base })).status, 409);
  assert.deepEqual((await request('document', base)).body.definition, definition);
});

test('document edits reject stale content and preserve the last checkpoint on save failure', async t => {
  const { save, runtime, root } = await setup(t);
  const { body: { draftId } } = await save();
  const expectedHash = root.authoring.get(draftId).contentHash;
  const edit = { draftId, expectedHash, definition: { ...definition, text: 'revised' } };
  assert.equal((await save({ draftId })).status, 400);
  assert.equal((await save({ ...edit, expectedHash: '0'.repeat(64) })).status, 409);
  const checkpoint = runtime.save;
  runtime.save = async () => { throw new Error('save failed'); };
  assert.equal((await save(edit)).body.error, 'save failed');
  assert.deepEqual(root.record, runtime.saved);
  runtime.save = checkpoint;
  const replacement = await save(edit);
  assert.equal(replacement.status, 200, replacement.body.error);
  assert.equal(root.authoring.get(replacement.body.draftId).replaces, draftId);
  assert.equal(root.authoring.get(draftId).status, 'discarded');
  assert.equal((await save(edit)).status, 409);
});

test('owner, idle, schema and UTF-8 size checks are enforced without expanding other request budgets', async t => {
  const { request, save, root } = await setup(t);
  assert.equal((await request('document-draft', { definition }, 'guest')).status, 403);
  assert.equal((await request('document', {}, 'guest')).status, 403);
  root.agent.status = 'running';
  assert.equal((await save()).status, 409);
  root.agent.status = 'idle';
  assert.equal((await save({ approvedBy: 'user' })).status, 400);
  assert.equal((await save({ definition: { ...definition, id: '../bad' } })).status, 400);
  assert.equal((await save({ definition: { ...definition, text: '\ud800' } })).status, 400);
  const text = '😀'.repeat(128 * 1024);
  assert.equal((await save({ definition: { ...definition, text: text + 'a' } })).status, 413);
  assert.equal((await request('discard', { reason: text })).status, 413);
  assert.equal(root.record.assetDrafts.length, 0);
  assert.equal((await save({ definition: { ...definition, text } })).status, 200);
  assert.equal(root.record.assetDrafts[0].definition.text, text);
});

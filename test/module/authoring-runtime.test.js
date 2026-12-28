import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { AssetLibrary } from '../../src/module/assets.js';
import { defaultRootModule } from '../../src/plugin.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { canonical } from '../../src/store/canonical.js';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';

const skillDefinition = { format: 'slot-agents/skill', version: 1, id: 'authored-checker', title: 'Human reviewed checker', context: 'Use only for assigned work.', tools: {
  check: { description: 'Return authored structured output', entry: 'bin/check.mjs', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, outputSchema: { type: 'object' }, timeoutMs: 1000 },
} };
async function harness(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'authoring-runtime-test-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'authoring-runtime-test-')), true);
  const values = new Map(), key = 'd'.repeat(64);
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const library = new AssetLibrary({ workspace });
  const make = async (options, existing) => ({ agent: existing ?? { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (agent, options) => make(options, agent), createRole: options => make(options), async followup() {}, async dispose() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace } } };
  const ctx = { on() { return () => {}; }, agents: { get: id => id === agent.id ? agent : undefined }, get: () => ({ requestRejection: () => undefined }) };
  const runtime = new ModuleRuntime(ctx, { adapter, library: () => library, roots: { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key, anchor, module }) } });
  t.after(async () => {
    while (runtime.operations.size || runtime.queues.size) await Promise.all([...runtime.operations, ...runtime.queues.values()]);
    await runtime.dispose();
    await rm(workspace, { recursive: true, force: true });
  });
  await runtime.initialize(agent, defaultRootModule());
  const root = runtime.root(agent.id);
  const invoke = async (name, args) => {
    const tool = root.coordinator.row.options.tools.find(tool => tool.name === name);
    assert.ok(tool, `Coordinator has ${name}`);
    const result = await tool.execute(args, { agent, signal: new AbortController().signal });
    await Promise.all([...runtime.operations, ...runtime.queues.values()]);
    return result;
  };
  const route = async (operation, { method = 'GET', body, query = '' } = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    req.method = method; req.url = `/plugins/slot-agents/${operation}?rootId=root&${query}`; req.headers = { 'content-type': 'application/json' };
    const res = { setHeader() {}, writeHead(code) { this.status = code; }, end(value) { this.body = JSON.parse(value); } };
    await moduleDashboardHandler(ctx, runtime, operation)(req, res);
    return res;
  };
  const marker = join(workspace, 'authored-code-executed');
  const files = { 'bin/check.mjs': `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)},'executed'); process.stdout.write('{}');\n` };
  return { workspace, marker, files, agent, runtime, root, library, invoke, route };
}
test('incremental draft tool and human endpoint preserve unrelated positions and bind semantic review to exact draft', async t => {
  const h = await harness(t);
  const original = createSupervisedModuleSpec({ id: 'patchable', context: 'Shared preamble and prior notes' });
  const { id, hash, revision } = await h.library.put('modules', original);
  const args = { kind: 'modules', base: { id, hash, revision }, patch: { positions: {
    supervisor: { context: 'Prior notes' }, worker: { tools: { allow: ['read'] } },
  }, limits: { reviewPolicy: 'aggressive' } } };
  await assert.rejects(h.invoke('draft_asset', { ...args, definition: original }), /either definition or patch/);
  const draft = await h.invoke('draft_asset', args);
  const preview = await h.invoke('preview_asset', { draftId: draft.id });
  assert.equal(preview.valid, true, JSON.stringify(preview.errors));
  assert.deepEqual(preview.definition.positions.reviewer, original.positions.reviewer);
  assert.ok(preview.risks.some(item => item.type === 'text-rewritten' && item.path === '/positions/supervisor/context'));
  for (const path of ['/positions/worker/tools/allow', '/limits/reviewPolicy']) {
    assert.ok(preview.risks.some(item => item.type === 'authority-or-contract' && item.path === path));
  }
  const publish = reviewedRisks => h.route('publish', { method: 'POST', body: {
    rootId: 'root', draftId: draft.id, expectedHash: draft.contentHash, reviewedRisks,
  } });
  assert.equal((await publish()).status, 400);
  assert.equal((await publish('0'.repeat(64))).status, 400);
  assert.equal((await h.library.latest('modules', id)).revision, revision);
  const success = await publish(preview.reviewHash);
  assert.equal(success.status, 200, success.body.error);
  assert.equal(success.body.result.revision, revision + 1);
  assert.equal(h.root.record.assetPublications[0].reviewedRisks, preview.reviewHash);
  assert.equal((await publish(preview.reviewHash)).status, 400);
});

async function assertUnpublished(h) {
  const listing = await h.library.list('skills');
  assert.equal(listing.entries.length, 0); assert.deepEqual(listing.errors, []);
  await assert.rejects(stat(h.marker), { code: 'ENOENT' });
}

test('real model-facing draft and preview never publish or execute authored code', { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  const draft = await h.invoke('draft_asset', { kind: 'skills', definition: skillDefinition, files: h.files });
  assert.equal(draft.definition.id, 'authored-checker'); assert.match(draft.contentHash, /^[a-f0-9]{64}$/);
  const preview = await h.invoke('preview_asset', { draftId: draft.id });
  assert.equal(preview.valid, true); assert.equal(preview.authoredCodeExecuted, false); assert.equal(preview.approvalRequired, true);
  assert.equal(preview.files[0].path, 'bin/check.mjs');
  assert.equal(preview.contentHash, draft.contentHash);
  assert.equal(h.root.coordinator.row.options.tools.some(tool => /publish/.test(tool.name)), false);
  await assert.rejects(h.runtime.executeTool(h.root, h.root.coordinator, 'publish_asset', { draftId: draft.id }, { agent: h.agent }), /not wired/);
  await assert.rejects(h.root.authoring.publish(draft.id, { expectedHash: draft.contentHash, approvedBy: 'user:root', approval: {} }), /approval denied/);
  await assertUnpublished(h);
  const state = await h.root.store.store.active('module-state', 'root');
  assert.equal(state.assetDrafts.length, 1);
  assert.equal(state.assetDrafts[0].contentHash, draft.contentHash);
  assert.equal(state.assetPublications.length, 0);
});

test('real human publication endpoint requires POST exact hash idle identity and publishes verified bytes only', { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  const draft = await h.invoke('draft_asset', { kind: 'skills', definition: skillDefinition, files: h.files });
  const payload = { rootId: 'root', draftId: draft.id, expectedHash: draft.contentHash };
  const listed = await h.route('drafts'); assert.equal(listed.status, 200); assert.equal(listed.body.drafts[0].id, draft.id);
  const preview = await h.route('draft', { query: `draftId=${draft.id}` }); assert.equal(preview.body.contentHash, draft.contentHash);
  assert.equal((await h.route('publish', { query: `draftId=${draft.id}&expectedHash=${draft.contentHash}` })).status, 405);
  assert.equal((await h.route('publish', { method: 'POST', body: { ...payload, expectedHash: '0'.repeat(64) } })).status, 400);
  assert.equal((await h.route('publish', { method: 'POST', body: { rootId: 'root', draftId: draft.id } })).status, 400);
  h.agent.status = 'running';
  assert.match((await h.route('publish', { method: 'POST', body: payload })).body.error, /Coordinator turn/);
  h.agent.status = 'idle';
  await assert.rejects(h.runtime.publishApprovedAsset(h.root, payload, { id: 'root' }), /Exact live root/);
  await assertUnpublished(h);
  const published = await h.route('publish', { method: 'POST', body: payload });
  assert.equal(published.status, 200, published.body.error);
  const ref = published.body.result;
  assert.equal(ref.id, skillDefinition.id); assert.equal(ref.kind, 'skills'); assert.equal(ref.revision, 1); assert.match(ref.hash, /^[a-f0-9]{64}$/);
  const entry = await h.library.resolve('skills', { id: ref.id, revision: ref.revision, hash: ref.hash });
  assert.equal(await readFile(join(entry.packageRoot, 'bin/check.mjs'), 'utf8'), h.files['bin/check.mjs']);
  const manifest = JSON.parse(await readFile(join(entry.packageRoot, 'manifest.json'), 'utf8'));
  assert.equal(manifest.digest, ref.hash); assert.equal(Object.hasOwn(manifest.files, 'manifest.json'), false);
  const assetList = await h.route('assets', { query: 'kind=skills' });
  assert.equal(assetList.status, 200); assert.equal(assetList.body.coverage.complete, true);
  assert.deepEqual(assetList.body.entries.map(({ id, revision, hash }) => ({ id, revision, hash })), [{ id: ref.id, revision: 1, hash: ref.hash }]);
  assert.equal(h.root.record.assetPublications.length, 1);
  assert.equal(h.root.record.assetPublications[0].approvedBy, 'user:root');
  await assert.rejects(stat(h.marker), { code: 'ENOENT' });
});

test('real human discard endpoint persists status and removes the draft from the pending list', { timeout: 5000 }, async (t) => {
  const h = await harness(t);
  const definition = { format: 'slot-agents/document', version: 1, id: 'discard-me', text: 'Bad draft' };
  const draft = await h.invoke('draft_asset', { kind: 'documents', definition });
  const listed = await h.route('drafts');
  assert.equal(listed.status, 200); assert.equal(listed.body.drafts[0].id, draft.id);
  h.agent.status = 'running';
  assert.match((await h.route('discard', { method: 'POST', body: { rootId: 'root', draftId: draft.id, reason: 'Wrong draft' } })).body.error, /Coordinator turn/);
  h.agent.status = 'idle';
  const discarded = await h.route('discard', { method: 'POST', body: { rootId: 'root', draftId: draft.id, reason: 'Wrong draft' } });
  assert.equal(discarded.status, 200, discarded.body.error);
  assert.equal(discarded.body.result.status, 'discarded');
  const after = await h.route('drafts');
  assert.equal(after.status, 200); assert.deepEqual(after.body.drafts, []);
  const stored = h.root.record.assetDrafts.find(item => item.id === draft.id);
  assert.equal(stored.status, 'discarded'); assert.equal(stored.discardReason, 'Wrong draft');
  const state = await h.root.store.store.active('module-state', 'root');
  assert.equal(state.assetDrafts.find(item => item.id === draft.id).status, 'discarded');
});

test('sibling Supervisors cannot preview or replace another instance draft even knowing its UUID', { timeout: 10000 }, async (t) => {
  const h = await harness(t);
  const drain = async () => { while (h.runtime.operations.size || h.runtime.queues.size) await Promise.all([...h.runtime.operations, ...h.runtime.queues.values()]); };
  const use = async (member, name, args, end = false) => {
    const tool = member.row.options.tools.find(tool => tool.name === name); assert.ok(tool);
    const result = await tool.execute(args, { agent: member.row.agent, signal: new AbortController().signal });
    if (end) await h.runtime.afterTurn(member, { data: { reason: { kind: 'completed' } } });
    await drain(); return result;
  };
  const instantiate = async alias => {
    const result = await h.invoke('instantiate_module', { module: createSupervisedModuleSpec({ id: 'draft-team' }), alias });
    await use(h.runtime.members.get(h.root.record.rootProvisionerId), 'fulfill_provision', {}, true);
    await h.invoke('call_module', { instanceId: result.instanceId, objective: 'Prepare private reusable draft' });
    return { id: result.instanceId, supervisor: h.runtime.roleMember(h.root, result.instanceId, 'Supervisor') };
  };
  const a = await instantiate('a'), b = await instantiate('b');
  const definition = { format: 'slot-agents/document', version: 1, id: 'private-draft', text: 'Instance A private candidate content' };
  const authored = await use(a.supervisor, 'draft_asset', { kind: 'documents', definition });
  assert.deepEqual(h.root.record.assetDraftOwners[authored.id], { ownerId: a.supervisor.id, instanceId: a.id });
  assert.equal((await use(a.supervisor, 'preview_asset', { draftId: authored.id })).definition.text, definition.text);
  const before = canonical(h.root.record.assetDrafts);
  await assert.rejects(use(b.supervisor, 'preview_asset', { draftId: authored.id }), /not owned/);
  await assert.rejects(use(b.supervisor, 'draft_asset', { kind: 'documents', definition: { ...definition, text: 'replace sibling draft' }, replaces: authored.id }), /not owned/);
  assert.equal(canonical(h.root.record.assetDrafts), before);
  assert.equal((await h.invoke('preview_asset', { draftId: authored.id })).definition.text, definition.text);
  const replacement = await use(a.supervisor, 'draft_asset', { kind: 'documents', definition: { ...definition, text: 'Owned replacement' }, replaces: authored.id });
  assert.equal(replacement.replaces, authored.id);
  assert.deepEqual(h.root.record.assetDraftOwners[replacement.id], { ownerId: a.supervisor.id, instanceId: a.id });
  assert.deepEqual((await h.library.list('documents')).entries, []);
});

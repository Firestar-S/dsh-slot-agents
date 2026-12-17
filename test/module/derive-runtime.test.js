import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { defaultRootModule } from '../../src/plugin.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

test('human root saves a ready instance definition as an owned unpublished draft', { timeout: 5000 }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'module-derive-'));
  const values = new Map();
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const make = options => ({ agent: { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (existing, options) => ({ agent: existing, options, async dispose() {} }), createRole: make, resumeRole: make, async followup() {}, async dispose() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace } } };
  const ctx = { on() { return () => {}; }, agents: { get: id => id === agent.id ? agent : undefined }, get: () => ({}) };
  const runtime = new ModuleRuntime(ctx, { adapter, roots: { initialize: (rootId, _agent, module) => ModuleStore.initialize({ workspace, rootId, key: 'c'.repeat(64), anchor, module }) } });
  t.after(async () => { await runtime.dispose(); await rm(workspace, { recursive: true, force: true }); });
  await runtime.initialize(agent, defaultRootModule());
  const root = runtime.root('root');
  const child = createSupervisedModuleSpec({ id: 'child-team' });
  const instance = root.registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'child', module: child, moduleRef: null, bindings: {} });

  const draft = runtime.saveInstanceDraft(root, { instanceId: instance.id, id: 'reusable-team', title: 'Reusable' }, agent);
  assert.equal(draft.assetId, 'reusable-team');
  assert.equal(draft.kind, 'modules');
  assert.match(draft.contentHash, /^[a-f0-9]{64}$/);
  const stored = root.authoring.get(draft.id);
  assert.equal(stored.definition.id, 'reusable-team');
  assert.equal(stored.definition.entry, 'supervisor');
  assert.equal('moduleInstances' in stored.definition, false);
  assert.equal('sessions' in stored.definition, false);
  assert.deepEqual(root.record.assetDraftOwners[draft.id], { ownerId: 'root', instanceId: null });
  assert.equal(stored.provenance.kind, 'instance-definition');
  assert.equal(stored.provenance.source, 'root-session');
  assert.equal(stored.provenance.instanceId, instance.id);
  assert.equal(stored.provenance.definitionHash, instance.definitionHash);
  assert.equal(stored.provenance.calls.total, 0);
  assert.match(stored.provenance.note, /No transcripts/);
  const preview = await root.authoring.preview(draft.id);
  assert.deepEqual(preview.provenance, stored.provenance);
  assert.equal(root.record.assetDrafts.length, 1);

  // Only the exact live root may mint human drafts, and creating instances are refused.
  assert.throws(() => runtime.saveInstanceDraft(root, { instanceId: instance.id, id: 'other' }, { id: 'root' }), /Exact live root/);
  root.registry.instance(instance.id).status = 'creating';  assert.throws(() => runtime.saveInstanceDraft(root, { instanceId: instance.id, id: 'later' }, agent), /Provisioning is not finished/);
  assert.equal(root.record.assetDrafts.length, 1);
});

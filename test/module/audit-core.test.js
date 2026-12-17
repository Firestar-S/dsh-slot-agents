import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AssetLibrary } from '../../src/module/assets.js';
import { ModuleAuthoring } from '../../src/module/authoring.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { materializePackageTools } from '../../src/module/tools.js';

const exact = ({ id, revision, hash }) => ({ id, revision, hash });
const missing = id => ({ id, revision: 1, hash: 'a'.repeat(64) });
const derived = (kind, id, base) => ({ format: `slot-agents/${kind}`, version: 1, id, extends: base });
const tool = { description: 'Read a package resource', entry: 'main.mjs', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } };
async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'slot-audit-core-'));
  assert.equal(resolve(workspace), workspace);
  assert.ok(workspace.startsWith(join(tmpdir(), 'slot-audit-core-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const library = new AssetLibrary({ workspace });
  const author = new ModuleAuthoring({}, library, { authorizePublish: () => true });
  return { workspace, library, author };
}

test('audit: sparse module extends previews and publishes after resolving its base', async t => {
  const { library, author } = await fixture(t);
  const base = await library.put('modules', createSupervisedModuleSpec({ id: 'base' }));
  const draft = author.draft('modules', derived('module', 'child', exact(base)));
  const preview = await author.preview(draft.id);
  assert.equal(preview.valid, true);
  const published = await author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash });
  assert.equal((await library.compile(exact(published))).compiled.positions.worker.role, 'Agent');
});




test('audit: inherited module tool declarations require reviewed draft resources', async t => {
  const { library, author } = await fixture(t);
  const base = await library.put('modules', { ...createSupervisedModuleSpec({ id: 'base' }), tools: { run: tool } }, { files: { 'main.mjs': "process.stdout.write('{}')" } });
  const draft = author.draft('modules', derived('module', 'child', exact(base)));
  const preview = await author.preview(draft.id);
  assert.equal(preview.valid, false);
  assert.ok(preview.errors.some(item => /missing from draft files/.test(item.message)));
});

test('audit: module preview rejects unresolved resources in composed child modules', async t => {
  const { library, author } = await fixture(t);
  const child = createSupervisedModuleSpec({ id: 'child' });
  child.positions.worker.skills = [missing('nested-missing-skill')];
  const published = await library.put('modules', child);
  const parent = createSupervisedModuleSpec({ id: 'parent' });
  parent.uses.child = { module: exact(published) };
  const draft = author.draft('modules', parent);
  const preview = await author.preview(draft.id);
  assert.equal(preview.valid, false);
  assert.ok(preview.unresolvedReferences.some(item => item.ref.id === 'nested-missing-skill'));
});

test('audit: composed child execution topology is checked during preview', async t => {
  const { library, author } = await fixture(t);
  const child = await library.put('modules', { format: 'slot-agents/module', version: 1, id: 'child', positions: { supervisor: { role: 'Supervisor' } }, entry: 'supervisor' });
  const parent = createSupervisedModuleSpec({ id: 'parent' });
  parent.uses.child = { module: exact(child) };
  const preview = await author.preview(author.draft('modules', parent).id);
  assert.equal(preview.valid, false);
  assert.ok(preview.errors.some(item => /requires|Agent position/.test(item.message)));
});

test('audit: module preview rejects reference bindings with no catalog resolver', async t => {
  const { author } = await fixture(t);
  const definition = createSupervisedModuleSpec({ id: 'parent' });
  definition.interface.inputs.artifact = { type: 'artifact', default: missing('unresolvable') };
  const preview = await author.preview(author.draft('modules', definition).id);
  assert.equal(preview.valid, false);
  assert.ok(preview.unresolvedReferences.some(item => item.ref.id === 'unresolvable'));
});

test('audit: inherited module tools execute when reviewed resource bytes are supplied', async t => {
  const { library, author } = await fixture(t);
  const files = { 'main.mjs': "process.stdout.write('{}')" };
  const base = await library.put('modules', { ...createSupervisedModuleSpec({ id: 'base' }), tools: { run: tool } }, { files });
  const draft = author.draft('modules', derived('module', 'child', exact(base)), files);
  const published = await author.publish(draft.id, { approvedBy: 'host:user', expectedHash: draft.contentHash });
  const compiled = await library.compile(exact(published));
  const [materialized] = await materializePackageTools({ ...published, body: { tools: compiled.compiled.tools } }, { alias: 'module', authorize: () => true });
  assert.deepEqual(await materialized.execute({}), {});
});

test('audit: package tool rejects changed imported resources after materialization', async t => {
  const { library } = await fixture(t);
  const entry = await library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'sample', tools: { run: tool } }, { files: {
    'main.mjs': "import {value} from './helper.mjs'; process.stdout.write(JSON.stringify({value}));",
    'helper.mjs': 'export const value = 1;',
  } });
  const [materialized] = await materializePackageTools(entry, { alias: 'sample', authorize: () => true });
  assert.deepEqual(await materialized.execute({}), { value: 1 });
  await writeFile(join(entry.packageRoot, 'helper.mjs'), 'export const value = 2;');
  await assert.rejects(materialized.execute({}), /digest mismatch|SHA-256 mismatch/);
});

test('audit: valid package ids can materialize tools without an explicit alias', async t => {
  const { library } = await fixture(t);
  for (const id of ['sum-check', 'a.very.long.package.identifier.exceeding.twenty.four.characters', '123']) {
    const entry = await library.put('skills', { format: 'slot-agents/skill', version: 1, id, tools: { run: tool } }, { files: { 'main.mjs': "process.stdout.write('{}')" } });
    const [materialized] = await materializePackageTools(entry, { authorize: () => true });
    assert.match(materialized.name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/);
    assert.deepEqual(await materialized.execute({}), {});
  }
});

test('audit: a changed tool declaration cannot select a different manifest-owned script', async t => {
  const { library } = await fixture(t);
  const entry = await library.put('skills', { format: 'slot-agents/skill', version: 1, id: 'sample', tools: { run: tool } }, { files: {
    'main.mjs': "process.stdout.write('{}')", 'other.mjs': "process.stdout.write('{}')",
  } });
  entry.body.tools.run.entry = 'other.mjs';
  await assert.rejects(materializePackageTools(entry, { alias: 'sample', authorize: () => true }), /declaration.*mismatch/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tempWorkspace } from '../support/temp.js';
import { AssetLibrary, moduleCard, normalizeSkillSpec } from '../../src/module/assets.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

test('native asset library compiles an inline-seat module and returns a discoverable card', async t => {
  const root = await tempWorkspace('module-assets-');
  const library = new AssetLibrary({ workspace: root, root });
  const module = createSupervisedModuleSpec({ id: 'inspect' });
  module.positions.worker.context = 'Read carefully';
  module.positions.worker.tools = { allow: ['read'], deny: [] };
  const entry = await library.put('modules', module);
  const resolved = await library.compile({ id: entry.id, revision: entry.revision, hash: entry.hash });
  assert.equal(resolved.compiled.positions.worker.context, 'Read carefully');
  assert.equal(moduleCard(entry).id, 'inspect');
  const result = await library.search('modules', { query: 'inspect' });
  assert.equal(result.entries.length, 1); assert.equal(result.coverage.complete, true);
  await assert.rejects(library.resolve('modules', { id: entry.id, revision: entry.revision, hash: 'a'.repeat(64) }), /digest/);
});
test('latest search filters current metadata only and never falls back under a corrupt publication', async () => {
  const workspace = await tempWorkspace('asset-latest-');
  const library = new AssetLibrary({ workspace });
  const publish = (id, title) => library.put('documents', { format: 'slot-agents/document', version: 1, id, title, text: '' });
  const old = await publish('guide', 'former');
  const current = await publish('guide', 'current');
  await publish('other', 'unrelated');
  assert.deepEqual((await library.search('documents', { query: 'former' })).entries, []);
  assert.equal((await library.search('documents', { query: 'current' })).entries[0].revision, current.revision);

  await writeFile(join(current.packageRoot, 'definition.json'), '{}');
  await assert.rejects(library.latest('documents', 'guide'));
  const result = await library.search('documents');
  assert.deepEqual(result.entries.map(entry => entry.id), ['other']);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.coverage.invalid, 1);
  assert.equal(result.errors[0].revision, current.revision);
  const history = await library.search('documents', { query: 'former', latest: false });
  assert.deepEqual(history.entries.map(entry => entry.hash), [old.hash]);
});

test('skill is optional context plus implementation declarations, not slot or tool grant', () => {
  const skill = normalizeSkillSpec({ format: 'slot-agents/skill', version: 1, id: 'reader', context: 'Read inputs' });
  assert.deepEqual(skill.tools, {});
  assert.throws(() => normalizeSkillSpec({ ...skill, slot: { type: 'tool' } }), /unknown/);
  assert.throws(() => normalizeSkillSpec({ ...skill, tools: { run: { description: 'run', entry: '../escape', inputSchema: {}, outputSchema: {} } } }), /relative/);
});

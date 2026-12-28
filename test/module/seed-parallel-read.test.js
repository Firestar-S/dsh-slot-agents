import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pairSpec, readerSpec, seedParallelRead } from '../../scripts/seed-parallel-read.mjs';
import { AssetLibrary } from '../../src/module/assets.js';
import { createExecutionPlan } from '../../src/module/execution-plan.js';
import { createCompositionPlan, resolveReadyInputs } from '../../src/module/wiring.js';
import { normalizeBindings } from '../../src/module/ports.js';

const exact = ({ id, revision, hash }) => ({ id, revision, hash });
async function fixture(t) {
  const prefix = resolve(tmpdir(), 'parallel-read-seed-');
  const workspace = await mkdtemp(prefix);
  assert.ok(resolve(workspace) === workspace && workspace.startsWith(prefix));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const destinationLibrary = join(workspace, 'library');
  return { workspace, destinationLibrary, library: new AssetLibrary({ workspace }) };
}

test('parallel-read dry-run validates both definitions but creates nothing; the CLI requires an explicit destination', async t => {
  const { workspace, destinationLibrary } = await fixture(t);
  await assert.rejects(seedParallelRead({ apply: true }), /destination-library/);
  await assert.rejects(seedParallelRead({ destinationLibrary, apply: 'false' }), /boolean/);
  const report = await seedParallelRead({ destinationLibrary });
  assert.equal(report.apply, false);
  assert.deepEqual(report.planned.map(p => p.id), ['parallel-read-reader', 'parallel-read']);
  assert.deepEqual(report.published, []);
  const script = resolve(import.meta.dirname, '../../scripts/seed-parallel-read.mjs');
  const cli = (...args) => spawnSync(process.execPath, [script, ...args], { cwd: workspace, stdio: 'ignore' }).status;
  assert.equal(cli('--apply'), 1);
  assert.equal(cli('--destination-library', '--apply'), 1);
  assert.equal(cli('--destination-library', destinationLibrary, '--apply', '--unknown'), 1);
  assert.equal(cli('--destination-library', destinationLibrary), 0);
  assert.deepEqual(await readdir(workspace), []);
  assert.equal(cli('--destination-library', destinationLibrary, '--apply'), 0);
  assert.deepEqual((await readdir(join(destinationLibrary, 'module'))).sort(), ['parallel-read', 'parallel-read-reader']);
});

test('immutable parallel-read publications use the real reader package digest on both branches and accept the sample', async t => {
  const { destinationLibrary, library } = await fixture(t);
  const report = await seedParallelRead({ destinationLibrary, apply: true });
  const [reader, pair] = report.published.map(exact);
  const leaf = await library.resolve('modules', reader);
  const { body, compiled } = await library.compile(pair);
  assert.deepEqual(leaf.body, readerSpec());
  assert.deepEqual(body, pairSpec(reader));
  assert.equal(body.id, 'parallel-read');
  assert.ok(body.parallelRead.objective.trim());
  const parent = createExecutionPlan(compiled);
  assert.equal(parent.roles.Agent, undefined);
  assert.equal(parent.runtime.reviewMode, 'gated');
  assert.equal(parent.runtime.delegateSupervisor, true);
  assert.equal(body.interface.outputs.comparison.type, 'string');
  assert.equal(body.interface.outputs.comparison.required, true);
  const single = createExecutionPlan(leaf.body);
  assert.deepEqual(single.roles, { Agent: 'reader' });
  assert.deepEqual(single.positions.reader.tools.allow, []);
  assert.ok(single.runtime.maxAgents >= 2 && single.runtime.maxSubordinates >= 2);
  assert.equal(leaf.body.interface.outputs.observation.type, 'string');
  assert.equal(leaf.body.interface.outputs.observation.required, true);
  const plan = createCompositionPlan(compiled);
  assert.deepEqual(plan.dependencies, { left: [], right: [] });
  for (const alias of ['left', 'right']) {
    assert.deepEqual(body.uses[alias].module, reader);
    const { ready, bindings } = resolveReadyInputs(plan, alias, { parentInputs: report.example.inputs });
    assert.equal(ready, true);
    assert.deepEqual(bindings, { instance: {}, call: { material: { kind: 'inline', value: report.example.inputs.material } } });
  }
  for (const spec of [body, leaf.body]) assert.throws(() => normalizeBindings(spec.interface.inputs, {}), /missing required input material/);
  assert.deepEqual((await seedParallelRead({ destinationLibrary, apply: true })).published, report.published);
  assert.equal((await library.list('modules')).entries.length, 2);
});

test('conflicting parent is rejected before publishing a missing reader, even in dry-run', async t => {
  const { destinationLibrary, library } = await fixture(t);
  const other = await library.put('modules', { ...readerSpec(), id: 'parallel-read' });
  for (const apply of [false, true]) await assert.rejects(seedParallelRead({ destinationLibrary, apply }), /conflict.*parallel-read/i);
  assert.deepEqual((await library.list('modules')).entries.map(exact), [exact(other)]);
});

test('even matching reader definitions with unexpected attachments are a conflict', async t => {
  const { destinationLibrary, library } = await fixture(t);
  const other = await library.put('modules', readerSpec(), { files: { 'notes.txt': '附加说明' } });
  await assert.rejects(seedParallelRead({ destinationLibrary, apply: true }), /conflict.*parallel-read-reader/i);
  assert.deepEqual((await library.list('modules')).entries.map(exact), [exact(other)]);
});

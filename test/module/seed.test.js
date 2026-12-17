import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { nativeSeedDefinitions, seedModules } from '../../scripts/seed-modules.mjs';
import { AssetLibrary } from '../../src/module/assets.js';
import { materializeSkill } from '../../src/module/tools.js';
import { createExecutionPlan, projectPositionInputs } from '../../src/module/execution-plan.js';
import { normalizeBindings } from '../../src/module/ports.js';
import { canonical } from '../../src/store/canonical.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function fixture(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'module-seed-test-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'module-seed-test-')), true);
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const destinationLibrary = join(workspace, 'native-library');
  return { workspace, destinationLibrary, library: new AssetLibrary({ workspace, root: destinationLibrary }) };
}
function cli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['scripts/seed-modules.mjs', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject); child.once('close', code => resolve({ code, stdout, stderr }));
  });
}

test('seed definitions are deterministic native data with package-local implementations', () => {
  const first = nativeSeedDefinitions(), second = nativeSeedDefinitions();
  assert.equal(canonical(first), canonical(second));
  assert.deepEqual(first.map(entry => `${entry.kind}/${entry.body.id}`), ['skills/sum-check', 'skills/sum-inverse-check', 'documents/slot-agents-test-brief', 'documents/slot-agents-test-brief-alt', 'modules/inspector', 'modules/deep-team', 'modules/validate-with-loaded-skill', 'modules/supervised-team', 'modules/document-qa']);
  for (const entry of first.filter(entry => entry.kind === 'skills')) {
    const source = entry.files[entry.body.tools.check.entry];
    assert.equal(typeof source, 'string');
    assert.doesNotMatch(source, /import|readFile|writeFile|process\.argv/);
    assert.match(source, /process\.stdin/);
    assert.match(source, /process\.stdout/);
  }
});

test('default dry-run validates definitions without creating destination or production writes', async (t) => {
  const { workspace, destinationLibrary } = await fixture(t);
  const report = await seedModules({ destinationLibrary });
  assert.equal(report.apply, false); assert.equal(report.complete, true);
  assert.equal(report.planned.length, 9); assert.deepEqual(report.published, []);
  assert.deepEqual(await readdir(workspace), []);
  await assert.rejects(seedModules(), /Explicit/);
  const result = await cli(['--destination-library', destinationLibrary]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).apply, false);
  assert.deepEqual(await readdir(workspace), []);
  const missing = await cli(['--apply']);
  assert.equal(missing.code, 1); assert.match(missing.stderr, /Explicit/);
});

test('apply publishes verified immutable packages and repeated seed deduplicates', async (t) => {
  const { destinationLibrary, library } = await fixture(t);
  const first = await seedModules({ destinationLibrary, apply: true });
  assert.equal(first.published.length, 9); assert.equal(first.complete, true);
  const manifests = await Promise.all(first.published.map(entry => readFile(join(entry.packageRoot, 'manifest.json'), 'utf8')));
  const second = await seedModules({ destinationLibrary, apply: true });
  assert.deepEqual(second.published.map(exact), first.published.map(exact));
  assert.deepEqual(await Promise.all(second.published.map(entry => readFile(join(entry.packageRoot, 'manifest.json'), 'utf8'))), manifests);
  for (const kind of ['modules', 'skills', 'documents']) {
    const listing = await library.list(kind);
    assert.equal(listing.coverage.complete, true);
    assert.deepEqual(listing.errors, []);
  }
  for (const entry of first.published.filter(entry => entry.kind === 'modules')) {
    const compiled = await library.compile(exact(entry));
    const plan = createExecutionPlan(compiled.compiled);
    if (entry.id === 'inspector') assert.equal(plan.roles.Agent, 'worker');
    else assert.equal(plan.roles.Supervisor, 'supervisor');
  }
  const brief = await library.latest('documents', 'slot-agents-test-brief');
  assert.match(brief.body.text, /负责人：QA/);
  assert.match(brief.body.text, /2026-12-05 18:00/);
  const qa = await library.latest('modules', 'document-qa');
  const qaPlan = createExecutionPlan((await library.compile(exact(qa))).compiled);
  assert.equal(qaPlan.roles.Supervisor, 'supervisor');
  assert.equal(qa.body.interface.inputs.document.binding, 'instance');
  assert.equal(qa.body.interface.inputs.question.binding, 'call');
  const deep = await library.latest('modules', 'deep-team');
  assert.equal(deep.body.interface.outputs.result.required, true);
  assert.equal(deep.body.positions.supervisor.outputs.result.required, true);
});

for (const [id, last, mismatch, code] of [['sum-check', '0000000A', '0000000B', 'FAIL_SUM'], ['sum-inverse-check', 'FFFFFFF5', 'FFFFFFF4', 'FAIL_INVERSE']]) {
  test(`${id} actual JSON-stdio execution reports pass, mismatch, shape and malformed errors`, async (t) => {
    const { destinationLibrary, library } = await fixture(t);
    await seedModules({ destinationLibrary, apply: true });
    const entry = await library.latest('skills', id);
    const materialized = await materializeSkill(entry, { alias: 'checker', authorize: () => true });
    assert.match(materialized.context, /actual verdict/);
    assert.equal(materialized.tools.length, 1);
    const tool = materialized.tools[0];
    const prefix = ['00000001', '00000002', '00000003', '00000004'];
    const pass = await tool.execute({ text: [...prefix, last].join('\r\n') + '\r\n' });
    assert.equal(pass.verdict, 'pass'); assert.deepEqual(pass.errors, []);
    assert.equal(pass.evidence.sum32, '0x0000000A'); assert.equal(pass.evidence.readOnly, true);
    assert.equal(pass.evidence.expected, `0x${last}`);
    const fail = await tool.execute({ text: [...prefix, mismatch].join('\n') });
    assert.equal(fail.verdict, 'fail'); assert.equal(fail.errors[0].code, code); assert.equal(fail.errors[0].line, 5);
    const malformed = await tool.execute({ text: ['00000001', 'invalid!', '00000003', '00000004', last].join('\n') });
    assert.equal(malformed.verdict, 'error'); assert.equal(malformed.errors[0].code, 'ERROR_LINE_FORMAT'); assert.equal(malformed.errors[0].line, 2);
    const shape = await tool.execute({ text: prefix.join('\n') });
    assert.equal(shape.verdict, 'fail'); assert.equal(shape.errors[0].code, 'FAIL_SHAPE'); assert.equal(shape.evidence.sum32, null);
    await assert.rejects(tool.execute({ text: 'x', path: '/etc/passwd' }), /unknown property/);
    assert.deepEqual((await readdir(entry.packageRoot)).sort(), ['bin', 'definition.json', 'manifest.json']);
  });
}

test('u32 wrapping and inverse-zero use unsigned BigInt semantics', async (t) => {
  const { destinationLibrary, library } = await fixture(t);
  await seedModules({ destinationLibrary, apply: true });
  for (const [id, expected] of [['sum-check', '00000000'], ['sum-inverse-check', 'FFFFFFFF']]) {
    const { tools: [tool] } = await materializeSkill(await library.latest('skills', id), { alias: 'wrap', authorize: () => true });
    const result = await tool.execute({ text: ['FFFFFFFF', '00000001', '00000000', '00000000', expected].join('\n') });
    assert.equal(result.verdict, 'pass'); assert.equal(result.evidence.sum32, '0x00000000');
  }
});

test('legacy collisions are explicit unsupported errors, never rewritten or deleted', async (t) => {
  const { destinationLibrary } = await fixture(t);
  const legacy = join(destinationLibrary, 'skill/sum-check');
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, '1.json'), '{"legacy":true}');
  await assert.rejects(seedModules({ destinationLibrary, apply: true }), /Legacy package unsupported/);
  assert.equal(await readFile(join(legacy, '1.json'), 'utf8'), '{"legacy":true}');
});

test('validate-with-loaded-skill is a read-only native port of the old workflow', async (t) => {
  const { destinationLibrary, library } = await fixture(t);
  await seedModules({ destinationLibrary, apply: true });
  const module = (await library.latest('modules', 'validate-with-loaded-skill')).body;
  assert.equal(module.interface.inputs.validationSkill.binding, 'instance');
  assert.equal(module.interface.inputs.target.binding, 'call');
  assert.deepEqual(module.positions.worker.tools.allow, ['read', 'glob']);
  assert.deepEqual(module.positions.worker.tools.deny, ['write', 'edit', 'bash']);
  for (const name of ['verdict', 'files', 'errors', 'evidence']) assert.equal(module.positions.worker.outputs[name].required, true);
  const source = await readFile(join((await library.latest('modules', 'validate-with-loaded-skill')).packageRoot, 'definition.json'), 'utf8');
  assert.doesNotMatch(source, /positional|\$input|slot-agents-flow|process\.argv/i, 'no legacy CLI or flow syntax survives in the published definition');

  // The Agent enumerates and reads; the skill only receives inline text.
  const skill = await library.latest('skills', 'sum-check');
  const { tools: [check] } = await materializeSkill(skill, { alias: 'validator', authorize: () => true });
  const passText = ['00000001', '00000002', '00000003', '00000004', '0000000A'].join('\n');
  assert.equal((await check.execute({ text: passText })).verdict, 'pass');
  assert.equal((await check.execute({ text: passText.replace('0000000A', '0000000B') })).verdict, 'fail');

  const bindings = normalizeBindings(module.interface.inputs, { validationSkill: exact(skill), target: 'data/**/*.txt' });
  const projected = await projectPositionInputs(module, 'worker', bindings, { resolve: (_kind, ref) => library.resolve('skills', ref) });
  assert.equal(projected.skills.length, 1);
  assert.deepEqual(projected.inputs.target.value, 'data/**/*.txt');
  const reviewer = await projectPositionInputs(module, 'reviewer', bindings);
  assert.deepEqual(reviewer.skills, [], 'Reviewer never receives the skill implementation, only reviewed evidence');
  const plan = createExecutionPlan((await library.compile(exact(await library.latest('modules', 'validate-with-loaded-skill')))).compiled);
  assert.equal(plan.roles.Supervisor, 'supervisor');
});

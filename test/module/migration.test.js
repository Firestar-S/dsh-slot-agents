import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, symlink, access, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { migrateModules } from '../../scripts/migrate-modules.mjs';
import { AssetLibrary } from '../../src/module/assets.js';
import { sha256 } from '../../src/store/canonical.js';
import { directoryLinkType } from '../support/platform-fs.js';

const flow = (id, extra = {}) => ({ id, title: id, flow: { version: 1, slots: [{ id: 'task', type: 'task', context: 'Task contract' }, { id: 'native', type: 'tool', tools: { allow: ['read'], deny: ['bash'] } }, { id: 'boss', type: 'agent', role: 'Supervisor', context: 'Supervise', loads: ['task'] }, { id: 'review', type: 'agent', role: 'Reviewer', loads: ['task'] }, { id: 'hire', type: 'agent', role: 'Provisioner', loads: [] }, { id: 'worker', type: 'agent', role: 'Agent', loads: ['native'] }], graph: { entry: 'boss', edges: [] }, ...extra } });
const workspaces = [];
after(async () => { for (const root of workspaces) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'module-migration-'));
  workspaces.push(root);
  const source = join(root, 'legacy'), destination = join(root, 'native');
  await mkdir(source);
  return { root, source, destination };
}
async function legacy(source, kind, body, revision = 1) {
  const path = join(source, kind, ...(kind === 'employee' ? ['templates'] : []), body.id, `${revision}.json`);
  const record = { format: `slot-agents/${kind === 'employee' ? 'employee-template' : kind}`, version: 1, id: body.id, revision, body, hash: sha256(body) };
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, JSON.stringify(record));
  return { id: body.id, revision, hash: record.hash, path };
}
const exact = ({ id, revision, hash }) => ({ id, revision, hash });

test('migration defaults dry-run, latest revision only, source unchanged and destination absent', async () => {
  const { source, destination } = await fixture();
  await legacy(source, 'workflow', flow('team'));
  const last = await legacy(source, 'workflow', { ...flow('team'), title: 'Latest team' }, 2);
  const before = await readFile(last.path, 'utf8');
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination });
  assert.equal(report.apply, false);
  assert.equal(report.planned.length, 1);
  assert.equal(report.published.length, 0);
  assert.equal(report.planned[0].source.revision, 2);
  assert.equal(report.planned[0].pinsAreProvisional, true);
  assert.equal(report.semanticReviewComplete, false);
  assert.ok(report.warnings.some(item => /output contract/i.test(item.message)));
  assert.equal(await readFile(last.path, 'utf8'), before);
  await assert.rejects(access(destination), { code: 'ENOENT' });
});

test('apply writes immutable native module packages with loaded context, tools and declared consumption', async () => {
  const { source, destination } = await fixture();
  const body = flow('team', { inputs: { reference: { type: 'document', description: 'Evidence' } } });
  body.flow.slots.find(slot => slot.id === 'worker').loads.push({ $input: 'reference' });
  const old = await legacy(source, 'workflow', body);
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination, apply: true });
  assert.equal(report.unresolved.length, 0);
  assert.equal(report.published.length, 1);
  const library = new AssetLibrary({ workspace: source, root: destination });
  const entry = await library.latest('modules', 'team');
  assert.notEqual(entry.hash, old.hash);
  assert.equal(entry.body.positions.worker.tools.allow[0], 'read');
  assert.equal(entry.body.positions.worker.tools.deny[0], 'bash');
  assert.deepEqual(entry.body.positions.worker.consumes, ['reference']);
  assert.match(entry.body.positions.boss.context, /Task contract/);
  assert.equal(entry.body.interface.inputs.reference.required, true);
  assert.equal(entry.body.interface.inputs.reference.binding, 'instance');
  assert.deepEqual(entry.body.interface.outputs, {});
  assert.equal((await readdir(join(destination, 'module', 'team', '1'))).includes('manifest.json'), true);
  assert.equal(JSON.parse(await readFile(old.path, 'utf8')).hash, old.hash);
  const repeat = await migrateModules({ sourceLibrary: source, destinationLibrary: destination, apply: true });
  assert.equal(repeat.published[0].target.hash, entry.hash);
});

test('dependency-first nested workflows remap exact package digests and parent input wiring', async () => {
  const { source, destination } = await fixture();
  const nested = await legacy(source, 'workflow', flow('z-child', { inputs: { evidence: { type: 'document' } } }));
  await legacy(source, 'workflow', flow('a-parent', { inputs: { evidence: { type: 'document' } }, 'x-nested': { nested: { workflow: exact(nested), dispatchFrom: 'boss', inputs: { evidence: { $input: 'evidence' } } } } }));
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination, apply: true });
  assert.equal(report.unresolved.length, 0);
  assert.deepEqual(report.published.map(item => item.source.id), ['z-child', 'a-parent']);
  const library = new AssetLibrary({ workspace: source, root: destination });
  const parent = await library.latest('modules', 'a-parent');
  const child = await library.latest('modules', 'z-child');
  assert.deepEqual(parent.body.uses.nested.module, exact(child));
  assert.notEqual(parent.body.uses.nested.module.hash, nested.hash);
  assert.deepEqual(parent.body.wiring, [{ from: { instance: '$', port: 'evidence' }, to: { instance: 'nested', port: 'evidence' } }]);
  const dry = await migrateModules({ sourceLibrary: source, destinationLibrary: destination });
  assert.equal(dry.unresolved.length, 0);
});

test('documents, skills and employee templates remap into native refs without treating prose as skills', async () => {
  const { source, destination } = await fixture();
  const skill = await legacy(source, 'skill', { id: 'knowledge', title: 'Knowledge', slot: { type: 'slot', context: 'Helpful background', tools: {} } });
  const document = await legacy(source, 'document', { id: 'evidence', text: 'Document body' });
  const employee = await legacy(source, 'employee', { id: 'worker-template', role: 'Agent', context: ['Use care'], skills: ['Prose capability'], skillSlots: [exact(skill)], contextSlots: [exact(document)], tools: { allow: ['read'], deny: [] } });
  const body = flow('team', { extensions: { runtime: { roleTemplates: { Agent: { kind: 'template', ...exact(employee) } } } } });
  await legacy(source, 'workflow', body);
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination, apply: true });
  assert.deepEqual(report.unresolved, []);
  const library = new AssetLibrary({ workspace: source, root: destination });
  const employeeModule = await library.latest('modules', 'worker-template');
  const module = await library.latest('modules', 'team');
  const templateWorker = employeeModule.body.positions.worker;
  assert.match(templateWorker.context, /Prose capability/);
  assert.equal(templateWorker.skills[0].id, 'knowledge');
  assert.notEqual(templateWorker.skills[0].hash, skill.hash);
  assert.equal(templateWorker.documents[0].id, 'evidence');
  assert.equal('agent' in module.body.positions.worker, false);
  assert.match(module.body.positions.worker.context, /Use care/);
});

test('positional skill CLI remains unresolved with actionable manual contract report', async () => {
  const { source, destination } = await fixture();
  const skill = await legacy(source, 'skill', { id: 'positional', slot: { context: 'Run CLI', tools: { run: { kind: 'cli', entry: 'run.mjs', usage: 'node run.mjs <file>' } } } });
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination, apply: true });
  assert.equal(report.published.length, 0);
  assert.equal(report.unresolved.length, 1);
  assert.match(report.unresolved[0].message, /manual JSON-stdio adapter.*input\/output contract/);
  assert.equal(report.complete, false);
  assert.equal(JSON.parse(await readFile(skill.path, 'utf8')).body.slot.tools.run.kind, 'cli');
});

test('explicit JSON-stdio tool contract copies entry bytes into verified native package', async () => {
  const { source, destination } = await fixture();
  const skill = await legacy(source, 'skill', { id: 'native-protocol', slot: { context: 'Use JSON stdin', tools: { run: { protocol: 'json-stdio', entry: 'run.mjs', description: 'Run', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } } } } });
  const bytes = 'process.stdin.resume();\n';
  await writeFile(join(skill.path, '..', 'run.mjs'), bytes);
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination, apply: true });
  assert.deepEqual(report.unresolved, []);
  const library = new AssetLibrary({ workspace: source, root: destination });
  const entry = await library.latest('skills', 'native-protocol');
  assert.equal(entry.body.tools.run.entry, 'tools/run.mjs');
  assert.equal(await readFile(join(entry.packageRoot, 'tools/run.mjs'), 'utf8'), bytes);
  assert.ok(report.warnings.some(item => /imports/.test(item.message)));
});

test('corruption never falls back to older revision or reuses unverified hashes', async () => {
  const { source, destination } = await fixture();
  await legacy(source, 'workflow', flow('team'));
  const latest = await legacy(source, 'workflow', flow('team'), 2);
  const record = JSON.parse(await readFile(latest.path, 'utf8')); record.body.title = 'tampered';
  await writeFile(latest.path, JSON.stringify(record));
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination });
  assert.equal(report.planned.length, 0);
  assert.match(report.unresolved[0].message, /hash mismatch/);
});

test('same, overlapping, and symlink-aliased libraries refuse, drafts/task records ignored', async () => {
  const { root, source, destination } = await fixture();
  await assert.rejects(migrateModules({ sourceLibrary: source, destinationLibrary: source }), /distinct/);
  await assert.rejects(migrateModules({ sourceLibrary: source, destinationLibrary: join(source, 'native') }), /distinct/);
  await symlink(source, join(root, 'alias'), directoryLinkType);
  await assert.rejects(migrateModules({ sourceLibrary: source, destinationLibrary: join(root, 'alias') }), /distinct/);
  await mkdir(join(source, 'employee/staging/task'), { recursive: true });
  await writeFile(join(source, 'employee/staging/task/draft.json'), 'invalid json');
  await mkdir(join(source, 'task-record/live'), { recursive: true });
  await writeFile(join(source, 'task-record/live/root.json'), 'invalid json');
  const report = await migrateModules({ sourceLibrary: source, destinationLibrary: destination });
  assert.deepEqual(report.unresolved, []);
  assert.deepEqual(report.planned, []);
  assert.equal(await readFile(join(source, 'task-record/live/root.json'), 'utf8'), 'invalid json');
});

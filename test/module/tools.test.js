import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PackageStore } from '../../src/store/package-store.js';
import { materializeSkill, materializePackageTools, packageToolName, hostOutputSchema } from '../../src/module/tools.js';
import { canCreateFileSymlinks } from '../support/platform-fs.js';

test('Host presentation projects nested bounds without mutating native output validation', () => {
  const schema = { type: 'object', properties: { rows: { type: 'array', minItems: 1, maxItems: 3, items: { type: 'integer', minimum: 0, maximum: 99 } } }, required: ['rows'], additionalProperties: false };
  assert.deepEqual(hostOutputSchema(schema), { type: 'object', properties: { rows: { type: 'array', items: { type: 'integer' } } }, required: ['rows'], additionalProperties: false });
  assert.equal(schema.properties.rows.minItems, 1);
  assert.equal(schema.properties.rows.items.maximum, 99);
});

const objectSchema = { type: 'object', properties: { value: { type: 'integer', minimum: 0, maximum: 100 } }, required: ['value'], additionalProperties: false };
const script = `let text=''; for await (const chunk of process.stdin) text += chunk; const input=JSON.parse(text); process.stdout.write(JSON.stringify({value:input.value+1}));`;
const declaration = (extra = {}) => ({ description: 'Transform structured input', entry: 'bin/tool.mjs', inputSchema: objectSchema, outputSchema: objectSchema, timeoutMs: 2000, ...extra });
async function fixture(t, { source = script, tool = declaration(), kind = 'skills', tools = { transform: tool } } = {}) {
  const workspace = await mkdtemp(join(tmpdir(), 'module-tools-test-'));
  assert.equal(resolve(workspace), workspace);
  assert.equal(workspace.startsWith(join(tmpdir(), 'module-tools-test-')), true);
  // Windows may retain the terminated tool's working-directory handle briefly.
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const store = new PackageStore({ workspace });
  const entry = await store.put(kind, { format: `slot-agents/${kind === 'skills' ? 'skill' : 'module'}`, version: 1, id: 'sample', context: 'Instructions accompanying implementations', tools }, { files: { 'bin/tool.mjs': source } });
  return { workspace, entry, store };
}

test('materializes context and host-complete ToolDefinitions with JSON subprocess execution', async (t) => {
  const { entry } = await fixture(t);
  const calls = [];
  const exec = { assignmentId: 'active' };
  const result = await materializeSkill(entry, { alias: 'math', authorize: (name, context) => { calls.push([name, context]); return true; } });
  assert.equal(result.context, entry.body.context);
  assert.equal(result.tools.length, 1);
  const tool = result.tools[0];
  assert.equal(tool.name, packageToolName('math', 'transform'));
  assert.deepEqual(tool.parameters, objectSchema);
  assert.deepEqual(tool.output.schema, { ...objectSchema, properties: { value: { type: 'integer' } } });
  assert.equal(tool.description, 'Transform structured input');
  const output = await tool.execute({ value: 5 }, exec);
  assert.deepEqual(output, { value: 6 });
  assert.deepEqual(tool.output.render({}, output), [{ type: 'text', text: '{"value":6}' }]);
  assert.equal(calls.length, 3);
  assert.equal(calls.every(([name, context]) => name === tool.name && context === exec), true);
});

test('package-owned module tools share the same materialization without skill metadata', async (t) => {
  const { entry } = await fixture(t, { kind: 'modules', source: `process.stdout.write(JSON.stringify({value:process.cwd().split(/[\\\\/]/).pop()==='1'?3:0}));` });
  const [tool] = await materializePackageTools(entry, { alias: 'module', authorize: () => true });
  assert.deepEqual(await tool.execute({ value: 0 }), { value: 3 });
  await assert.rejects(materializeSkill(entry), /native skill/);
});

test('tool names are deterministic, readable, <=64, and distinguish delimiter/truncation collisions', () => {
  const names = new Set();
  for (const [alias, name] of [['alpha', 'beta__gamma'], ['alpha__beta', 'gamma'], ['a'.repeat(24), 'b'.repeat(36)], ['a'.repeat(23) + 'z', 'b'.repeat(36)], ['alpha', 'transform']]) {
    const actual = packageToolName(alias, name);
    assert.equal(actual.length <= 64, true);
    assert.match(actual, /^[A-Za-z][A-Za-z0-9_-]*$/);
    assert.equal(packageToolName(alias, name), actual);
    names.add(actual);
  }
  assert.equal(names.size, 5);
  for (const alias of ['', '../bad', '_bad', 'a'.repeat(25)]) assert.throws(() => packageToolName(alias, 'tool'));
  for (const name of ['', '../bad', 'a'.repeat(37)]) assert.throws(() => packageToolName('alias', name));
});

test('authorization defaults deny, requires exact true, and checks revocation after execution', async (t) => {
  const { entry, workspace } = await fixture(t, { source: `import {writeFileSync} from 'node:fs'; writeFileSync('marker','executed'); process.stdout.write('{"value":1}');` });
  for (const authorize of [undefined, () => false, () => 1, () => 'true', async () => ({ allowed: true })]) {
    const [tool] = await materializePackageTools(entry, { alias: 'test', authorize });
    await assert.rejects(tool.execute({ value: 0 }), /Unauthorized/);
    await assert.rejects(readFile(join(entry.packageRoot, 'marker')), { code: 'ENOENT' });
  }
  let checks = 0;
  const [revoked] = await materializePackageTools(entry, { alias: 'test', authorize: () => ++checks < 3 });
  await assert.rejects(revoked.execute({ value: 0 }), /Unauthorized/);
  // Honest lifecycle: rejecting a revoked result does not roll back external effects.
  assert.equal(await readFile(join(entry.packageRoot, 'marker'), 'utf8'), 'executed');
  assert.equal(workspace.startsWith(tmpdir()), true);
});

test('input/output schemas are enforced at runtime and host schema edits cannot weaken validation', async (t) => {
  const { entry } = await fixture(t);
  const [tool] = await materializePackageTools(entry, { alias: 'test', authorize: () => true });
  tool.parameters.properties.value.minimum = -100;
  tool.output.schema.properties.value.maximum = 1000;
  for (const value of [{ value: -1 }, { value: '1' }, { value: 1, extra: true }, {}, { value: Infinity }]) await assert.rejects(tool.execute(value));
  await assert.rejects(tool.execute({ value: 100 }), /maximum/);
  assert.throws(() => tool.output.render({}, { value: 1000 }), /maximum/);
});

test('bounded schema subset rejects unsupported executable/ref schemas at materialization', async (t) => {
  for (const schema of [{ type: 'object', $ref: 'http://example.invalid/schema' }, { type: 'object', properties: { x: { type: 'string', pattern: '.*' } } }, { type: 'array' }]) {
    const { entry } = await fixture(t, { tool: declaration({ inputSchema: schema }) });
    await assert.rejects(materializePackageTools(entry, { alias: 'test', authorize: () => true }));
  }
});

for (const [name, source, expected] of [
  ['invalid JSON', `process.stdout.write('not-json')`, /exactly one JSON/],
  ['multiple JSON values', `process.stdout.write('{} {}')`, /exactly one JSON/],
  ['exit failure', `process.stderr.write('real failure'); process.exitCode=7;`, /7.*real failure/],
  ['output schema mismatch', `process.stdout.write('{"value":"no"}')`, /type integer/],
  ['excessive stdout', `process.stdout.write('x'.repeat(1100000))`, /stdout exceeded/],
  ['excessive stderr', `process.stderr.write('x'.repeat(1100000)); setTimeout(()=>{},5000)`, /stderr exceeded/],
]) {
  test(`subprocess reports ${name}`, async (t) => {
    const { entry } = await fixture(t, { source });
    const [tool] = await materializePackageTools(entry, { alias: 'test', authorize: () => true });
    await assert.rejects(tool.execute({ value: 0 }), expected);
  });
}

test('timeout and abort kill owned subprocess and report no compensation', async (t) => {
  const { entry } = await fixture(t, { source: 'setTimeout(()=>{},10000)', tool: declaration({ timeoutMs: 40 }) });
  const [tool] = await materializePackageTools(entry, { alias: 'test', authorize: () => true });
  await assert.rejects(tool.execute({ value: 0 }), /timed out.*not rolled back/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tool.execute({ value: 0 }, { signal: controller.signal }), /aborted/);
  const { entry: slow } = await fixture(t, { source: 'setTimeout(()=>{},10000)' });
  const [abortable] = await materializePackageTools(slow, { alias: 'test', authorize: () => true });
  const live = new AbortController();
  const execution = abortable.execute({ value: 0 }, { signal: live.signal });
  const timer = setTimeout(() => live.abort(), 40);
  try { await assert.rejects(execution, /aborted/); } finally { clearTimeout(timer); }
});

test('rejects traversal, missing files and non-package files', async (t) => {
  for (const path of ['../escape.mjs', '/absolute.mjs', 'a\\b', './tool.mjs', 'a//b', 'C:/x']) {
    const { entry } = await fixture(t, { tool: declaration({ entry: path }) });
    await assert.rejects(materializePackageTools(entry, { alias: 'test', authorize: () => true }), /package-relative/);
  }
  const { entry: missing } = await fixture(t, { tool: declaration({ entry: 'missing.mjs' }) });
  await assert.rejects(materializePackageTools(missing, { alias: 'test', authorize: () => true }), { code: 'ENOENT' });
  const { entry: unowned } = await fixture(t, { tool: declaration({ entry: 'unlisted.mjs' }) });
  await writeFile(join(unowned.packageRoot, 'unlisted.mjs'), script);
  await assert.rejects(materializePackageTools(unowned, { alias: 'test', authorize: () => true }), /not owned/);
});

test('rejects a package tool whose source file is a symbolic link', async (t) => {
  if (!(await canCreateFileSymlinks())) {
    t.skip('file symlinks cannot be created without Windows Developer Mode or SeCreateSymbolicLinkPrivilege');
    return;
  }
  const { entry, workspace } = await fixture(t);
  const outside = join(workspace, 'outside.mjs');
  await writeFile(outside, script);
  const source = join(entry.packageRoot, 'bin/tool.mjs');
  assert.equal(source, join(workspace, 'library/skill/sample/1/bin/tool.mjs'));
  await rm(source);
  await symlink(outside, source);
  await assert.rejects(materializePackageTools(entry, { alias: 'test', authorize: () => true }), /symlink/);
});

test('rechecks pinned implementation and manifest on invocation, snapshots identity', async (t) => {
  const { entry } = await fixture(t);
  const [tool] = await materializePackageTools(entry, { alias: 'test', authorize: () => true });
  entry.hash = '0'.repeat(64);
  entry.body.tools.transform.entry = '../escape';
  assert.deepEqual(await tool.execute({ value: 0 }), { value: 1 });
  await writeFile(join(entry.packageRoot, 'bin/tool.mjs'), `process.stdout.write('{"value":2}')`);
  await assert.rejects(tool.execute({ value: 0 }), /digest mismatch/);
  const { entry: other } = await fixture(t);
  const [otherTool] = await materializePackageTools(other, { alias: 'test', authorize: () => true });
  const manifestPath = join(other.packageRoot, 'manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.createdAt++;
  await writeFile(manifestPath, JSON.stringify(manifest));
  await assert.rejects(otherTool.execute({ value: 0 }), /manifest mismatch/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink, link, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { replayNativeSnapshot } from '../../src/dashboard/native-replay.js';
import { emptyModuleRecord } from '../../src/runtime/module-state.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { sha256 } from '../../src/store/canonical.js';
import { tempWorkspace } from '../support/temp.js';
import { canCreateFileSymlinks } from '../support/platform-fs.js';

const secret = 'SENSITIVE-DO-NOT-EXPORT';
const cli = fileURLToPath(new URL('../../scripts/replay-native.mjs', import.meta.url));
function fixture() {
  const module = createSupervisedModuleSpec();
  const body = emptyModuleRecord({ rootId: 'root', module, now: 10 });
  const registry = new ModuleInstances(body, { now: () => 20, id: (() => { let id = 0; return () => String(++id); })() });
  const instance = registry.instantiate({ ownerId: 'root', alias: 'native', module });
  const call = registry.beginCall(instance.id, 'root', { objective: secret });
  body.sessions.push({ id: 'supervisor', role: 'Supervisor', instanceId: instance.id, live: true, historical: false, prompt: secret });
  body.deliveries.push({ id: 'delivery', sessionId: 'supervisor', callId: call.id, state: 'queued', createdAt: 23, envelope: { secret }, signature: secret });
  body.requests.push({ id: 'request', from: 'supervisor', to: 'root', status: 'open', type: 'clarification', reason: secret, assignment: { callId: call.id, instanceId: instance.id, signature: secret } });
  body.taskContext = { version: 1, tasks: [{ id: 'task', state: 'active', createdAt: 21, callIds: [call.id], instanceIds: [instance.id], prompt: secret }], turns: [], messages: {}, pending: [] };
  const stats = { version: 3, rootId: 'root', bId: 'root', events: [], eventCount: 0,
    state: { tasks: { [call.id]: { tokens: 12, requests: 2, toolCalls: 3, failures: 0, successes: 1, startedAt: 20, lastEvaluatedAt: 24, lastFailure: secret } } } };
  body.supervision = { root: { ...stats, digest: sha256(stats) } };
  body.keys = secret; body.prompts = secret; body.arbitrary = { secret }; body.pauseReason = secret;
  return { format: 'slot-agents/module-state-envelope', version: 1, rootId: 'root', body, mac: 'a'.repeat(64), secret };
}
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const run = args => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('native envelope projection is pure, deterministic, historical and explicitly not MAC verified', () => {
  const input = freeze(fixture()), before = JSON.stringify(input);
  const result = replayNativeSnapshot(input);
  assert.equal(JSON.stringify(input), before);
  assert.deepEqual(replayNativeSnapshot(JSON.stringify(input)), result);
  assert.equal(result.mode, 'projection-only'); assert.equal(result.integrity, 'not-verified');
  assert.equal(result.humanReadOnly, true);
  assert.ok(Object.values(result.capabilities).every(value => value === false));
  assert.equal(result.root.createdAt, 10); assert.equal(result.calls[0].createdAt, 20);
  assert.equal(result.deliveries[0].createdAt, 23); assert.equal(result.supervision[0].lastEvaluatedAt, 24);
  assert.ok(result.sessions.every(row => row.live === false && row.historical === true && row.available === false));
  assert.equal(result.requests[0].canResolve, false); assert.equal(result.deliveries[0].canAbandon, false);
  assert.deepEqual(result.summary, { instances: 1, calls: 1, sessions: 2, tasks: 1, requests: 1, deliveries: 1, supervision: 1 });
  assert.deepEqual(result.diagnostics, []);
  const serialized = JSON.stringify(result);
  for (const forbidden of [secret, 'signature', 'envelope', 'prompts', 'keys', 'objective', 'lastFailure', 'arbitrary', 'contractHash']) assert.ok(!serialized.includes(forbidden), forbidden);
  result.calls[0].status = 'changed'; assert.notEqual(input.body.moduleCalls[0].status, 'changed');
});

test('unknown, legacy, partial, corrupt and mismatched root inputs fail closed without payload errors', () => {
  for (const format of ['slot-agents/workflow-state', 'unknown', 'slot-agents/module-state']) {
    assert.throws(() => replayNativeSnapshot({ ...fixture(), format }), { code: 'UNSUPPORTED_NATIVE_SNAPSHOT', message: /不支持该原生快照格式或版本/ });
  }
  for (const mutate of [e => { e.rootId = 'other'; }, e => { delete e.mac; }, e => { e.mac = secret; }, e => { delete e.body.sessions; }, e => { delete e.body.createdAt; }, e => { e.body.moduleCalls[0].status = 'invalid'; }, e => { e.body.taskContext.tasks[0].callIds = null; }, e => { e.body.supervision.root.state.tasks = null; }]) {
    const input = fixture(); mutate(input);
    assert.throws(() => replayNativeSnapshot(input), error => error.code === 'INVALID_NATIVE_SNAPSHOT' && !error.message.includes(secret));
  }
  assert.throws(() => replayNativeSnapshot('{broken'), { code: 'INVALID_NATIVE_SNAPSHOT', message: /原生模块快照无效或不完整/ });
  const hostile = {}; Object.defineProperty(hostile, 'format', { get() { throw new Error('must not execute'); }, enumerable: true });
  assert.throws(() => replayNativeSnapshot(hostile), { code: 'INVALID_NATIVE_SNAPSHOT', message: /原生模块快照无效或不完整/ });
});

test('duplicate identities fail explicitly and retained orphan references are diagnosed', () => {
  const duplicate = fixture(); duplicate.body.sessions.push({ ...duplicate.body.sessions[0] });
  assert.throws(() => replayNativeSnapshot(duplicate), error => error.diagnostics.some(d => d.code === 'duplicate-identity' && d.collection === 'sessions'));
  const corrupt = fixture(); corrupt.body.moduleCalls[0].instanceId = 'missing';
  assert.throws(() => replayNativeSnapshot(corrupt), error => error.diagnostics.some(d => d.code === 'orphan-reference' && d.collection === 'calls'));
  const retained = fixture(); retained.body.deliveries.push({ id: 'cancelled', sessionId: 'disposed', state: 'cancelled' });
  retained.body.taskContext.tasks[0].callIds.push('missing', 'missing');
  const projection = replayNativeSnapshot(retained);
  assert.ok(projection.diagnostics.some(d => d.collection === 'deliveries' && d.code === 'orphan-reference'));
  assert.ok(projection.diagnostics.some(d => d.collection === 'tasks' && d.code === 'duplicate-reference'));
});

test('CLI reads only explicit source, summary by default, opt-in JSON and exclusive snapshot output', async t => {
  const directory = await tempWorkspace('native-replay-');
  const source = join(directory, 'state.json'), out = join(directory, 'snapshot.json');
  await writeFile(source, JSON.stringify(fixture()));
  const before = hash(await readFile(source));
  const summary = run(['--state', source]); assert.equal(summary.status, 0, summary.stderr);
  assert.match(summary.stdout, /projection-only.*not-verified/); assert.ok(!summary.stdout.includes(secret)); assert.ok(!summary.stdout.includes('supervisor'));
  const json = run(['--state', source, '--json']); assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).integrity, 'not-verified'); assert.ok(!json.stdout.includes(secret));
  const exported = run(['--state', source, '--out', out]); assert.equal(exported.status, 0, exported.stderr);
  const snapshot = JSON.parse(await readFile(out, 'utf8')); assert.deepEqual(snapshot, JSON.parse(json.stdout));
  // Windows exposes only read-only semantics through stat mode; chmod(0600)
  // cannot be asserted there. Content equality and exclusive-create behavior
  // above remain platform-independent.
  if (process.platform !== 'win32') assert.equal((await stat(out)).mode & 0o777, 0o600);
  assert.equal(hash(await readFile(source)), before);
  const second = run(['--state', source, '--out', out]); assert.equal(second.status, 1); assert.deepEqual(JSON.parse(await readFile(out, 'utf8')), snapshot);
  for (const args of [[], ['--state'], ['--state', source, '--restore'], ['--state', source, '--json', '--json'], ['--discover'], ['--state', source, '--out']]) assert.equal(run(args).status, 1);
  assert.equal(hash(await readFile(source)), before);
});

test('CLI rejects source aliases before parsing and never truncates via realpath or hardlink', async t => {
  const directory = await tempWorkspace('native-replay-alias-');
  const source = join(directory, 'source.json'), hard = join(directory, 'hardlink.json');
  // Invalid JSON proves identity validation precedes parsing/projection.
  await writeFile(source, '{invalid SENSITIVE-DO-NOT-EXPORT');
  await link(source, hard);
  const before = hash(await readFile(source));
  for (const output of [source, join(directory, '.', 'source.json'), hard]) {
    const result = run(['--state', source, '--out', output]);
    assert.equal(result.status, 1); assert.match(result.stderr, /--out/); assert.ok(!result.stderr.includes(secret));
    assert.equal(hash(await readFile(source)), before);
  }
  const corrupt = run(['--state', source, '--out', join(directory, 'absent.json')]); assert.equal(corrupt.status, 1); assert.ok(!corrupt.stderr.includes(secret));
  await assert.rejects(stat(join(directory, 'absent.json')), { code: 'ENOENT' });
});

test('CLI refuses a source or output reached through a file symlink', async t => {
  if (!(await canCreateFileSymlinks())) {
    t.skip('file symlinks cannot be created without Windows Developer Mode or SeCreateSymbolicLinkPrivilege');
    return;
  }
  const directory = await tempWorkspace('native-replay-symlink-');
  const source = join(directory, 'source.json'), symbolic = join(directory, 'symlink.json');
  await writeFile(source, '{invalid SENSITIVE-DO-NOT-EXPORT');
  await symlink(source, symbolic);
  const before = hash(await readFile(source));
  const asOutput = run(['--state', source, '--out', symbolic]);
  assert.equal(asOutput.status, 1); assert.match(asOutput.stderr, /--out/); assert.ok(!asOutput.stderr.includes(secret));
  const asSource = run(['--state', symbolic, '--out', source]);
  assert.equal(asSource.status, 1); assert.match(asSource.stderr, /--out/); assert.ok(!asSource.stderr.includes(secret));
  assert.equal(hash(await readFile(source)), before);
  await assert.rejects(stat(join(directory, 'absent.json')), { code: 'ENOENT' });
});

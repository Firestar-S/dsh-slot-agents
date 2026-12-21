import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdir, readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../../scripts/verify-summary.mjs', import.meta.url));
// Fixture failures intentionally leave one bounded log; this suite removes it.
after(() => rm(join(tmpdir(), 'slot-agents-verify-fixture.log'), { force: true }));
function run(args) {
  // node:test exports this variable to children; a nested CLI must run standalone.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, [runner, 'fixture', '--', ...args], { encoding: 'utf8', env });
}
function logPath(result) {
  const value = result.stdout.match(/^Full log: (.+)$/m)?.[1];
  return value === 'removed after successful run' ? undefined : value;
}

test('successful verification hides output and removes its temporary log and test tempdir', async () => {
  const result = run(['node', '-e', 'console.log("verbose success"); console.error("verbose stderr")']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /\[PASS\] fixture/);
  assert.doesNotMatch(result.stdout, /verbose/);
  assert.match(result.stdout, /Full log: removed after successful run/);
  assert.equal(logPath(result), undefined);
});

test('failed verification preserves exit code and shows diagnostics', async () => {
  const result = run(['node', '-e', 'console.error("failure reason"); process.exit(7)']);
  assert.equal(result.status, 7);
  assert.match(result.stdout, /\[FAIL\] fixture/);
  assert.match(result.stdout, /failure reason/);
  assert.match(await readFile(logPath(result), 'utf8'), /failure reason/);
});

test('failed verification leaves no run directory and reuses one bounded failure log', async t => {
  const pending = async () => {
    const names = await readdir(tmpdir());
    return names.filter(name => name.startsWith('slot-agents-verify-') && !name.endsWith('.log'));
  };
  const before = new Set(await pending());
  const failure = run(['node', '-e', 'console.error("bounded failure"); process.exit(3)']);
  assert.equal(failure.status, 3);
  const path = logPath(failure);
  assert.ok(path, 'failure must retain diagnostics somewhere');
  assert.match(path, /^.*slot-agents-verify-.*\.log$/);
  assert.deepEqual((await pending()).filter(name => !before.has(name)), [], 'a failed run must remove its temporary directory');
  const second = run(['node', '-e', 'console.error("bounded failure"); process.exit(3)']);
  assert.equal(second.status, 3);
  assert.equal(logPath(second), path, 'repeated failures reuse one log instead of accumulating');
  t.after(() => rm(path, { force: true }));
});

test('launch failure is actionable and nonzero', () => {
  const result = run(['slot-agents-nonexistent-command-982731']);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Launch error:.*ENOENT/);
});

test('node test runner returns totals and keeps early failures in bounded excerpts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'slot-agents-summary-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const fixture = join(directory, 'fixture.test.mjs');
  await writeFile(fixture, `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('early failure', () => assert.fail('specific assertion'));\nfor (let i = 0; i < 100; i++) test('passing ' + i, () => {});\n`);
  const failure = run(['node', '--test', fixture]);
  assert.equal(failure.status, 1);
  assert.match(failure.stdout, /tests=101 pass=100 fail=1/);
  assert.match(failure.stdout, /specific assertion/);
  assert.ok(failure.stdout.length < 16000);
  await writeFile(fixture, `import test from 'node:test';\ntest('quiet passing fixture', () => {});\n`);
  const success = run(['node', '--test', fixture]);
  assert.equal(success.status, 0, success.stdout);
  assert.match(success.stdout, /tests=1 pass=1 fail=0/);
  assert.doesNotMatch(success.stdout, /quiet passing fixture/);
});

test('signal termination cannot be reported as success', () => {
  const result = run(['node', '-e', 'process.kill(process.pid, "SIGTERM")']);
  // On POSIX Node reports the signal and the verifier maps it to 128+signal.
  // Windows terminates the child with a nonzero exit code without a signal
  // marker; the safety property is identical and must still be a failure.
  assert.notEqual(result.status, 0);
  if (process.platform !== 'win32') {
    assert.equal(result.status, 143);
    assert.match(result.stdout, /Signal: SIGTERM/);
  }
  assert.match(result.stdout, /\[FAIL\]/);
});

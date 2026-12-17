#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { createWriteStream, createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';

const RUN_PREFIX = 'slot-agents-verify-';
const RUN_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// A killed run (SIGKILL, shell timeout, agent cancel) never reaches its own
// cleanup. Reclaim only this tool's old artifacts, never a concurrent run's.
async function sweepStaleArtifacts() {
  let entries;
  try { entries = await readdir(tmpdir(), { withFileTypes: true }); } catch { return; }
  const now = Date.now();
  for (const entry of entries) {
    if (!entry.name.startsWith(RUN_PREFIX)) continue;
    const path = join(tmpdir(), entry.name);
    try {
      const info = await stat(path);
      if (entry.isDirectory() && now - info.mtimeMs > RUN_MAX_AGE_MS) await rm(path, { recursive: true, force: true });
      else if (entry.isFile() && entry.name.endsWith('.log') && now - info.mtimeMs > LOG_MAX_AGE_MS) await rm(path, { force: true });
    } catch { /* another process may be reclaiming the same entry */ }
  }
}

// Keep verbose output on disk rather than in the calling agent's context.
const [label, separator, command, ...args] = process.argv.slice(2);
if (!label || separator !== '--' || !command) {
  console.error('Usage: node scripts/verify-summary.mjs <label> -- <command> [args...]');
  process.exitCode = 2;
} else {
  await sweepStaleArtifacts();
  const directory = await mkdtemp(join(tmpdir(), RUN_PREFIX));
  const logPath = join(directory, 'output.log');
  // Isolate every child tempdir under this run so fixture leaks are removed
  // together with the verification directory.
  const testTmp = join(directory, 'test-tmp');
  await mkdir(testTmp, { recursive: true });
  const log = createWriteStream(logPath);
  // A fixed reporter makes test totals and failure diagnostics independent of TTY.
  const nodeCommand = command === 'node' ? process.execPath : command;
  if ((nodeCommand === process.execPath) && args.includes('--test')
      && !args.some(arg => arg.startsWith('--test-reporter'))) {
    args.unshift('--test-reporter=tap');
  }
  const started = Date.now();
  const child = spawn(nodeCommand, args, { stdio: ['inherit', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: testTmp, TMP: testTmp, TEMP: testTmp } });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  let spawnError;
  child.on('error', error => { spawnError = error; });
  let interrupted;
  const handlers = new Map(['SIGINT', 'SIGTERM'].map(signal => {
    const handler = () => { interrupted = signal; child.kill(signal); };
    process.on(signal, handler);
    return [signal, handler];
  }));
  // If the log cannot be written, stop the child and fail rather than silently
  // claiming that complete diagnostic output was retained.
  let logError;
  log.on('error', error => { logError = error; child.kill('SIGTERM'); });
  const [code, signal] = await new Promise(resolve => child.on('close', (...result) => resolve(result)));
  for (const [name, handler] of handlers) process.off(name, handler);
  log.end();
  try { await finished(log); } catch (error) { logError = error; }

  const totals = new Map();
  const tail = [];
  const failures = [];
  let remaining = 0;
  if (!logError) {
    const lines = createInterface({ input: createReadStream(logPath), crlfDelay: Infinity });
    for await (const line of lines) {
      tail.push(line);
      if (tail.length > 60) tail.shift();
      const total = line.match(/^# (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) (.+)$/);
      if (total) totals.set(total[1], total[2]);
      if (/^\s*not ok \d+\b/.test(line)) remaining = 45;
      if (remaining > 0 && failures.length < 150) failures.push(line);
      remaining = /^\s*\.\.\.\s*$/.test(line) ? 0 : Math.max(0, remaining - 1);
    }
  }
  const ok = code === 0 && !signal && !spawnError && !logError && !interrupted;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${label} (${((Date.now() - started) / 1000).toFixed(2)}s)`);
  if (totals.has('tests')) {
    console.log(['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo']
      .filter(key => totals.has(key)).map(key => `${key}=${totals.get(key)}`).join(' '));
  }
  if (!ok) {
    if (spawnError) console.log(`Launch error: ${spawnError.message}`);
    if (logError) console.log(`Log error: ${logError.message}`);
    if (signal || interrupted) console.log(`Signal: ${signal || interrupted}`);
    if (failures.length) console.log('--- Failure excerpts (bounded) ---\n' + failures.join('\n'));
    console.log('--- Log tail (last 60 lines) ---\n' + tail.join('\n'));
  }
  await rm(testTmp, { recursive: true, force: true }).catch(() => {});
  if (ok) {
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    console.log('Full log: removed after successful run');
  } else {
    // Keep one bounded log per label instead of an unbounded run directory, so
    // repeated failures no longer accumulate in the system temp area.
    const safeLabel = String(label).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48) || 'run';
    const destination = join(tmpdir(), `${RUN_PREFIX}${safeLabel}.log`);
    let preserved;
    try {
      await rm(destination, { force: true });
      await rename(logPath, destination);
      preserved = destination;
    } catch {
      try { await copyFile(logPath, destination); preserved = destination; } catch { /* log is optional diagnostics */ }
    }
    await rm(directory, { recursive: true, force: true }).catch(() => {});
    console.log(`Full log: ${preserved ?? 'unavailable (temporary directory removed)'}`);
  }
  process.exitCode = ok ? 0 : spawnError || logError ? 1
    : code > 0 ? code
    : (signal || interrupted) === 'SIGINT' ? 130
    : (signal || interrupted) === 'SIGTERM' ? 143 : 1;
}

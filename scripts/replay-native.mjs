#!/usr/bin/env node
import { open, realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { replayNativeSnapshot } from '../src/dashboard/native-replay.js';

function argumentsOf(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!['--state', '--out', '--json', '--help'].includes(flag) || Object.hasOwn(options, flag)) throw new Error('Unknown or repeated argument');
    if (flag === '--state' || flag === '--out') {
      if (!args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Missing path argument');
      options[flag] = resolve(args[++i]);
    } else options[flag] = true;
  }
  if (!options['--help'] && !options['--state']) throw new Error('--state is required; no discovery or default state path');
  return options;
}
async function checkOutput(source, output, sourceStat) {
  if (!output) return;
  if (source === output) throw new Error('--out must not equal --state');
  try {
    const [target, targetStat] = await Promise.all([realpath(output), stat(output)]);
    if (target === source || (targetStat.dev === sourceStat.dev && targetStat.ino === sourceStat.ino)) throw new Error('--out aliases --state (symlink/hardlink)');
    throw new Error('--out must be a new file; existing files are never overwritten');
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
}
async function main() {
  const options = argumentsOf(process.argv.slice(2));
  if (options['--help']) {
    console.log('Usage: node scripts/replay-native.mjs --state PATH [--json] [--out NEW_PATH]\nOffline projection only; MAC integrity not verified. No restore, management or execution.\nDefault: counts only. --json: allowlisted projection. --out: exclusive human-read-only JSON snapshot.');
    return;
  }
  const source = await realpath(options['--state']);
  // Open the sole input read-only. Output identity checks happen before reading/parsing it.
  const input = await open(source, 'r');
  let projection;
  try {
    const info = await input.stat();
    if (!info.isFile()) throw new Error('--state must be a regular file');
    await checkOutput(source, options['--out'], info);
    projection = replayNativeSnapshot(await input.readFile('utf8'));
  } finally { await input.close(); }
  if (options['--out']) {
    // wx rejects symlinks, hardlinks, existing files and creation races, without truncation.
    const output = await open(options['--out'], 'wx', 0o600);
    try { await output.writeFile(`${JSON.stringify(projection, null, 2)}\n`, 'utf8'); }
    finally { await output.close(); }
  }
  if (options['--json']) console.log(JSON.stringify(projection, null, 2));
  else console.log(`Native replay: projection-only; integrity: not-verified; human read-only\n${Object.entries(projection.summary).map(([kind, count]) => `${kind}: ${count}`).join(', ')}\ndiagnostics: ${projection.diagnostics.length}\nManagement, mutation, restore and execution: unavailable`);
}
main().catch(error => {
  // Never echo raw source, JSON parse excerpts, record values, paths or schema errors.
  const known = ['--state is required; no discovery or default state path', 'Unknown or repeated argument', 'Missing path argument', '--state must be a regular file', '--out must not equal --state', '--out aliases --state (symlink/hardlink)', '--out must be a new file; existing files are never overwritten'];
  const message = known.includes(error.message) ? error.message : error.code === 'UNSUPPORTED_NATIVE_SNAPSHOT' ? 'Unsupported native snapshot format/version' : error.code === 'INVALID_NATIVE_SNAPSHOT' ? 'Invalid or partial native snapshot' : 'Cannot read native snapshot or create exclusive output';
  console.error(`Native replay failed: ${message}`);
  if (error.diagnostics?.length) console.error(`Association diagnostics: ${error.diagnostics.length}`);
  process.exitCode = 1;
});

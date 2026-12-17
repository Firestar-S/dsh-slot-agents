#!/usr/bin/env node
/**
 * Diagnose native module roots without starting the host.
 *
 * Reads each persisted root's signed body for status facts (the MAC is not
 * verified here: this is a read-only triage view, not an integrity authority),
 * and prints the exact next action for paused, stuck or failed roots.
 *
 *   node scripts/doctor.mjs                     # human summary
 *   node scripts/doctor.mjs --json              # machine-readable
 *   node scripts/doctor.mjs --prune-empty       # remove empty package id dirs
 */
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { libraryRoot } from '../src/store/library-paths.js';
import { pruneEmptyPackageDirs } from '../src/store/package-hygiene.js';

const ROOT = resolve(import.meta.dirname, '..');
const json = process.argv.includes('--json');
const pruneEmpty = process.argv.includes('--prune-empty');


/** Read the latest module-state object without claiming MAC verification. */
async function latestState(root, entry) {
  const rootId = JSON.parse(await readFile(join(root, entry, 'root.json'), 'utf8')).rootId;
  const manifests = (await readdir(join(root, entry, 'manifests'))).filter(name => /^\d{8}\.json$/.test(name)).sort().reverse();
  for (const name of manifests) {
    const manifest = JSON.parse(await readFile(join(root, entry, 'manifests', name), 'utf8'));
    const ref = manifest?.active?.['module-state']?.[rootId];
    if (!ref) continue;
    const object = JSON.parse(await readFile(join(root, entry, 'objects', 'module-state', entry, `${ref.r}.json`), 'utf8'));
    if (object?.body) return object.body;
  }
  throw new Error('No module-state commit found; start a new Slot Agents session');
}

async function roots() {
  const dir = join(libraryRoot(ROOT), 'task-record');
  let entries = [];
  try { entries = await readdir(dir); } catch { return []; }
  const out = [];
  for (const entry of entries.sort()) {
    if (entry === 'README.md') continue;
    try {
      out.push({ rootId: entry, body: await latestState(dir, entry) });
    } catch (error) {
      out.push({ rootId: entry, error: error.message });
    }
  }
  return out;
}

function describeBody({ rootId, body }) {
  const pending = (body.deliveries ?? []).filter(delivery => ['queued', 'sent', 'unconfirmed'].includes(delivery.state));
  const active = (body.moduleCalls ?? []).filter(call => !['succeeded', 'failed', 'cancelled', 'indeterminate'].includes(call.status));
  const creating = (body.moduleInstances ?? []).filter(instance => instance.status === 'creating');
  const failedCreations = creating.filter(instance => (instance.provisionFailures ?? []).length);
  const staleCalls = active.filter(call => !pending.some(delivery => delivery.callId === call.id));
  const actions = [];
  if (body.paused) {
    if (pending.some(delivery => !delivery.callId)) actions.push('Paused with a delivery that has no call: use recover_root {decision:"abandon-delivery", deliveryId}');
    if (pending.some(delivery => delivery.callId)) actions.push('Paused with an active-call delivery: use recover_root {decision:"abandon-call", callId} after checking it');
    if (!pending.length && !(body.moduleCalls ?? []).some(call => !['succeeded', 'failed', 'cancelled', 'indeterminate'].includes(call.status))) {
      actions.push('Paused with no pending work: use recover_root {decision:"resume-queued", reason}');
    }
  }
  for (const instance of failedCreations) actions.push(`Instance ${instance.id} (${instance.alias}) failed provisioning: retry_instantiation {instanceId} or create a new instance`);
  for (const instance of creating.filter(item => !(item.provisionFailures ?? []).length)) {
    const pendingForInstance = pending.some(delivery => delivery.assignment?.instanceId === instance.id || delivery.assignment?.targetInstanceId === instance.id);
    if (!pendingForInstance) actions.push(`Instance ${instance.id} (${instance.alias}) is stuck in creating with no pending delivery: retry_instantiation {instanceId} or create a new instance`);
  }
  for (const call of staleCalls) actions.push(`Call ${call.id} has no pending delivery but is ${call.status}: inspect_call, then cancel_call or recover_root`);
  return {
    rootId,
    cwd: body.cwd ?? null,
    enabled: body.enabled,
    paused: Boolean(body.paused),
    pauseReason: body.pauseReason ?? null,
    instances: (body.moduleInstances ?? []).map(instance => ({ id: instance.id, alias: instance.alias, status: instance.status,
      calls: instance.activeCallIds ?? [], failures: (instance.provisionFailures ?? []).length })),
    calls: (body.moduleCalls ?? []).map(call => ({ id: call.id, status: call.status, acceptance: call.acceptance, objective: String(call.objective ?? '').slice(0, 80) })),
    pendingDeliveries: pending.map(delivery => ({ id: delivery.id, state: delivery.state, callId: delivery.callId ?? null, purpose: delivery.assignment?.purpose ?? null })),
    queries: (body.queries ?? []).filter(query => !query.status).length,
    actions,
  };
}

const report = (await roots()).map(entry => entry.error ? { rootId: entry.rootId, error: entry.error, actions: ['Unreadable record; start a new Slot Agents session instead of editing it'] } : describeBody(entry));
const problems = report.filter(entry => entry.error || entry.paused || entry.actions.length);
const packageHygiene = await pruneEmptyPackageDirs(ROOT, { apply: pruneEmpty });

if (json) {
  console.log(JSON.stringify({ roots: report, problems: problems.length, packageHygiene }, null, 2));
} else {
  console.log(`Native module roots: ${report.length} (${problems.length} need attention)\n`);
  for (const entry of report) {
    if (entry.error) { console.log(`✖ ${entry.rootId}\n  ${entry.error}`); continue; }
    const flag = entry.paused ? '⏸' : entry.actions.length ? '!' : '·';
    console.log(`${flag} ${entry.rootId}${entry.paused ? ` — ${entry.pauseReason ?? 'paused'}` : ''}`);
    console.log(`  instances ${entry.instances.length} · calls ${entry.calls.length} · pending deliveries ${entry.pendingDeliveries.length}`);
    for (const delivery of entry.pendingDeliveries) console.log(`    delivery ${delivery.id} [${delivery.state}] purpose=${delivery.purpose ?? '—'} call=${delivery.callId ?? '—'}`);
    for (const instance of entry.instances.filter(item => item.status === 'creating' || item.failures)) console.log(`    instance ${instance.id} (${instance.alias}) status=${instance.status} failures=${instance.failures}`);
    for (const action of entry.actions) console.log(`  → ${action}`);
  }
  if (!problems.length) console.log('All roots are settled: no paused root, no pending delivery and no stuck creation.');
  if (packageHygiene.errors.length) {
    console.log(`\nPackage hygiene errors: ${packageHygiene.errors.length}`);
    for (const error of packageHygiene.errors) console.log(`  ✖ ${error.path}\n    ${error.message}`);
  }
  if (packageHygiene.empty.length) {
    console.log(`\nEmpty package id directories: ${packageHygiene.empty.length}`);
    const displayed = pruneEmpty ? packageHygiene.removed : packageHygiene.empty;
    for (const path of displayed) console.log(`  ${pruneEmpty ? 'removed' : 'empty'} ${path}`);
    if (!pruneEmpty) console.log('  Run with --prune-empty to remove them.');
  }
}

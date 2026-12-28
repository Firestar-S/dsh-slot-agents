import { CALL_TERMINAL } from '../core/taxonomy.js';

/** Ledger order is FIFO for queued calls. Only occupied slots sort by id. */
export function callIndexes(calls) {
  const active = new Map(), queued = new Map();
  for (const call of calls) {
    if (CALL_TERMINAL.has(call.status)) continue;
    const index = call.status === 'queued' ? queued : active;
    if (!index.has(call.instanceId)) index.set(call.instanceId, []);
    index.get(call.instanceId).push(call.id);
  }
  for (const ids of active.values()) ids.sort();
  return { active, queued };
}

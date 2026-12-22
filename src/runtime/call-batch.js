import { ModuleInstances } from './module-instances.js';
import { NativeLedger } from './native-ledger.js';

/** Copy only the child-launch write set. Existing ledger tasks, definitions and
 * history are read-only. Do not replace the live root: Host observers retain
 * references to its context and may append unrelated events during awaits.
 * The caller owns the per-root serial queue until publish() returns. */
export function stageChildCalls(live, parentId, prepared) {
  const source = live.record;
  const parent = live.registry.callRecord(parentId);
  const selected = new Set(prepared.map(item => item.instance.id));
  const draftParent = { ...parent };
  if (parent.composition) {
    draftParent.composition = { ...parent.composition, calls: { ...parent.composition.calls } };
  }
  const record = {
    ...source,
    moduleInstances: source.moduleInstances.map(item => selected.has(item.id) ? { ...item } : item),
    moduleCalls: source.moduleCalls.map(call => call === parent ? draftParent : call),
    ledger: { ...source.ledger, tasks: { ...source.ledger.tasks } },
    interactions: [], deliveries: [],
  };
  const registry = new ModuleInstances(record, live.registry);
  const links = [], monitored = [], seats = new Map(), deferred = [];
  const root = {
    ...live, record, registry, ledger: new NativeLedger(record),
    monitor: { register: call => monitored.push(call) },
    context: {
      forCall: id => live.context.forCall(id),
      link(kind, id, ids) {
        for (const taskId of ids) live.context.task(taskId);
        links.push([kind, id, ids]);
      },
    },
    childBatch: {
      defer: start => deferred.push(start),
      reserve(seat) {
        if (!seat?.capabilityReady || seats.has(seat)) throw new Error('Child entry Agent unavailable');
        const draft = { ...seat };
        seats.set(seat, draft);
        return draft;
      },
    },
  };
  const offset = source.moduleCalls.length;
  function publish() {
    const publishMonitor = live.monitor.stageRegistrations(monitored);
    // Re-read task ownership after the final await, before any visible write.
    const publishLinks = live.context.stageLinks(links);
    for (const instance of record.moduleInstances) {
      if (!selected.has(instance.id)) continue;
      const { activeCallIds, queuedCallIds, status } = instance;
      Object.assign(live.registry.instance(instance.id), { activeCallIds, queuedCallIds, status });
    }
    if (parent.composition) parent.composition.calls = draftParent.composition.calls;
    for (const call of record.moduleCalls.slice(offset)) {
      source.moduleCalls.push(call);
      source.ledger.tasks[call.taskId] = record.ledger.tasks[call.taskId];
    }
    for (const [seat, { callId, inputProjection }] of seats) Object.assign(seat, { callId, inputProjection });
    source.interactions.push(...record.interactions);
    source.deliveries.push(...record.deliveries);
    publishLinks();
    publishMonitor();
  }
  // Never open Host sessions on a speculative root. A failed launch after
  // publish is a failed child, not grounds to replay an already committed batch.
  async function startDeferred() {
    for (const start of deferred.splice(0)) await start(live);
  }
  return { root, publish, startDeferred };
}

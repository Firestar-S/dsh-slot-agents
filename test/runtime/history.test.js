import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import { tempWorkspace } from '../support/temp.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { NativeLedger } from '../../src/runtime/native-ledger.js';
import { readTaskDossier } from '../../src/dashboard/dossier-service.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const key = 'a'.repeat(64);

async function historyFixture() {
  const workspace = await tempWorkspace('history-pack-');
  const anchor = new (class {
    constructor() { this.values = new Map(); }
    async read(id) { return structuredClone(this.values.get(id) ?? null); }
    async write(id, value) { this.values.set(id, structuredClone(value)); }
  })();
  const module = createSupervisedModuleSpec();
  const store = await ModuleStore.initialize({ workspace, rootId: 'root', key, anchor, module });
  const registry = new ModuleInstances(store.record);
  const ledger = new NativeLedger(store.record);
  await ledger.registerActor({ id: 'root', role: 'Coordinator' });
  await ledger.registerActor({ id: 'worker', role: 'Supervisor' });
  const instance = registry.instantiate({ ownerId: 'root', alias: 'team', module });
  const call = registry.beginCall(instance.id, 'root', { objective: 'Inspect' });
  const task = await ledger.createTask('root', { id: 'task-1', definition: {
    target: { role: 'Supervisor' }, objective: 'Inspect', context: { callId: call.id, instanceId: instance.id, contractHash: call.contractHash }, constraints: [], acceptance: [],
  } });
  registry.bindTask(call.id, task.id);
  const token = value => ({ revision: value.revision, hash: value.hash });
  await ledger.bindTarget('root', task.id, 'worker');
  await ledger.dispatch('root', task.id, token(task));
  await ledger.start('worker', task.id, token(task));
  await ledger.complete('worker', task.id, { ...token(task), result: { summary: 'historical result', outputs: {}, evidence: ['evidence'], artifacts: [] } });
  registry.transition(call.id, 'root', 'running');
  registry.complete(call.id, { summary: 'historical result', evidence: ['evidence'] });
  registry.accept(call.id, 'root', 'accept', 'human');
  store.record.sessions.push({ id: 'seat-1', role: 'Supervisor', instanceId: instance.id, ownerId: 'root', position: 'supervisor' });
  store.record.deliveries.push({ id: 'delivery-1', sessionId: 'seat-1', callId: call.id, state: 'acknowledged',
    assignment: { callId: call.id, taskId: task.id }, envelope: { header: { callId: call.id }, payload: { text: 'secret handoff' } }, payload: { text: 'secret handoff' } });
  store.record.interactions.push({ header: { callId: call.id, rootId: 'root', kind: 'call', interactionId: 'interaction-1' }, payload: { text: 'secret handoff' } });
  store.record.taskContext = { version: 1, tasks: [{ id: 'user-task', state: 'archived', createdAt: 1, callIds: [call.id], instanceIds: [instance.id] }], turns: [], messages: {}, pending: [] };
  return { workspace, anchor, module, store, registry, ledger, instance, call, task };
}

test('archived complete calls are stored in signed history packs with hot links retained', async t => {
  const h = await historyFixture();
  const workspace = h.workspace;
  try {
    await h.store.save(h.store.record, { cool: true, busy: [] });
    assert.equal(h.store.record.version, 2);
    assert.ok(h.store.record.history.calls[h.call.id]);
    assert.equal(h.store.record.ledger.tasks['task-1'], undefined);
    assert.equal(h.store.record.ledger.archived['task-1'].historyCallId, h.call.id);
    assert.equal(h.store.record.deliveries[0].payload, undefined);
    assert.equal(h.store.record.interactions[0].payload, undefined);
    assert.equal(h.store.record.interactions[0].header.callId, h.call.id);
    const rows = await h.store.readHistory([h.call.id]);
    assert.equal(rows.get(h.call.id).tasks[0].result.summary, 'historical result');
    assert.equal(rows.get(h.call.id).deliveries[0].payload.text, 'secret handoff');
    assert.equal(rows.get(h.call.id).interactions[0].payload.text, 'secret handoff');
    const root = {
      id: 'root', record: h.store.record, context: { state: h.store.record.taskContext }, store: h.store,
      registry: h.registry, ledger: new NativeLedger(h.store.record),
    };
    const dossier = await readTaskDossier(root, { callId: h.call.id });
    assert.equal(dossier.ledgerTasks[0].definition.objective, 'Inspect');
    assert.equal(dossier.records.interactions[0].payload.text, 'secret handoff');
    assert.equal(dossier.coverage.incomplete, true);
  } finally {
    await h.store.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('pending work and active user tasks are never moved out of hot state', async t => {
  const h = await historyFixture();
  try {
    h.store.record.taskContext.tasks.push({ id: 'active-task', state: 'active', createdAt: 2, callIds: [], instanceIds: [] });
    h.store.record.taskContext.tasks[0].state = 'active';
    await h.store.save(h.store.record, { cool: true, busy: [] });
    assert.equal(h.store.record.version, 1);
    assert.equal(h.store.record.history, undefined);
    assert.ok(h.store.record.ledger.tasks['task-1']);
    assert.equal(h.store.record.deliveries[0].payload.text, 'secret handoff');
  } finally {
    await h.store.close();
    await rm(h.workspace, { recursive: true, force: true });
  }
});

test('reopening a cooled root verifies history references and can read a single call', async t => {
  const h = await historyFixture();
  try {
    await h.store.save(h.store.record, { cool: true, busy: [] });
    await h.store.close();
    const reopened = await ModuleStore.open({ workspace: h.workspace, rootId: 'root', key, anchor: h.anchor });
    try {
      assert.equal(reopened.record.version, 2);
      assert.equal((await reopened.readHistory([h.call.id])).get(h.call.id).tasks[0].id, 'task-1');
      reopened.record.history.calls[h.call.id] = 'f'.repeat(64);
      await assert.rejects(reopened.readHistory([h.call.id]), /History reference mismatch/);
    } finally { await reopened.close(); }
  } finally {
    await rm(h.workspace, { recursive: true, force: true });
  }
});

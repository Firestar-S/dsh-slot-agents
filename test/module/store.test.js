import test from 'node:test';
import assert from 'node:assert/strict';
import { tempWorkspace } from '../support/temp.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { NativeLedger } from '../../src/runtime/native-ledger.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
class Anchor {
  constructor() { this.values = new Map(); }
  async read(id) { return this.values.get(id) ?? null; }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
  async key() { return 'a'.repeat(64); }
}
test('native module state reopens with call identity and retained signed ledger', async t => {
  const workspace = await tempWorkspace('native-module-store-');
  const anchor = new Anchor(), key = 'a'.repeat(64), rootId = 'root';
  const module = createSupervisedModuleSpec();
  const store = await ModuleStore.initialize({ workspace, rootId, key, anchor, module });
  const ledger = new NativeLedger(store.record);
  await ledger.registerActor({ id: rootId, role: 'Coordinator' });
  const registry = new ModuleInstances(store.record);
  const instance = registry.instantiate({ ownerId: 'root', alias: 'a', module });
  const call = registry.beginCall(instance.id, 'root', { objective: 'Inspect' });
  await ledger.createTask('root', { id: 'task-1', definition: { target: { role: 'Supervisor' }, objective: 'Inspect', context: { callId: call.id, instanceId: instance.id, contractHash: call.contractHash }, constraints: [], acceptance: [] } });
  registry.bindTask(call.id, 'task-1');
  await store.save(); await store.close();
  const reopened = await ModuleStore.open({ workspace, rootId, key, anchor });
  try {
    assert.equal(reopened.record.moduleCalls[0].id, call.id);
    const reopenedLedger = new NativeLedger(reopened.record);
    assert.equal(reopenedLedger.getTask('task-1').definition.context.contractHash, call.contractHash);
    assert.equal(reopenedLedger.getTask('task-1').signatures[0].signerId, 'root');
    assert.equal(reopened.store.root().runtimeFormat, 'slot-agents/module-root');
  } finally { await reopened.close(); }
});

test('saving advances the caller-visible updatedAt, not just an internal clone', async t => {
  const workspace = await tempWorkspace('native-module-store-');
  const anchor = new Anchor(), key = 'a'.repeat(64), rootId = 'root';
  const store = await ModuleStore.initialize({ workspace, rootId, key, anchor, module: createSupervisedModuleSpec() });
  const record = store.record, before = record.updatedAt;
  await new Promise(resolve => setTimeout(resolve, 5));
  await store.save(record);
  assert.ok(record.updatedAt > before, 'the runtime-held record observes the save time');
  assert.equal(store.record.updatedAt, record.updatedAt);
  await store.close();
});

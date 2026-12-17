import test from 'node:test';
import assert from 'node:assert/strict';
import { HostAdapter } from '../../src/runtime/host-adapter.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';

test('runtime-owned default adapter registers no independent plugin disposal effect', async () => {
  const effects = [];
  const runtime = new ModuleRuntime({ effect: install => { effects.push(install); } });
  assert.ok(runtime.adapter instanceof HostAdapter);
  assert.equal(effects.length, 0, 'only the enclosing runtime lifecycle may release adapter rows');
  assert.equal(runtime.adapter.ownerDisposer, undefined);
  await runtime.dispose();
  assert.equal(runtime.adapter.closed, true);
});

test('standalone adapter retains its plugin-owned cleanup by default', async () => {
  const effects = [];
  const ctx = { effect: install => { const cleanup = install(); effects.push(cleanup); return cleanup; } };
  const adapter = new HostAdapter(ctx);
  assert.equal(effects.length, 1);
  assert.equal(typeof adapter.ownerDisposer, 'function');
  assert.equal(adapter.closed, false);
  await effects[0]();
  assert.equal(adapter.closed, true);
});

test('concurrent and repeated runtime disposal share one promise and close each resource once', async () => {
  const order = [];
  const gate = Promise.withResolvers();
  const runtime = new ModuleRuntime({}, { adapter: { async dispose() { order.push('adapter'); } } });
  runtime.operations.add(gate.promise);
  runtime.stopEvents = () => order.push('events');
  runtime.members.set('member', { row: { async dispose() { order.push('member'); } } });
  runtime.roots.set('root', { coordinator: { row: { async dispose() { order.push('coordinator'); } } }, store: { async close() { order.push('store'); } } });
  const first = runtime.dispose();
  const second = runtime.dispose();
  assert.equal(first, second, 'concurrent callers join the exact same teardown');
  assert.deepEqual(order, [], 'pending runtime operations drain before resource disposal');
  gate.resolve();
  await Promise.all([first, second]);
  assert.equal(runtime.dispose(), first);
  await runtime.dispose();
  assert.deepEqual(order, ['events', 'member', 'coordinator', 'store', 'adapter']);
  assert.equal(runtime.members.size, 0);
  assert.equal(runtime.roots.size, 0);
});

test('failed runtime disposal is memoized rather than closing resources again', async () => {
  let closes = 0;
  const failure = new Error('store close failed');
  const runtime = new ModuleRuntime({}, { adapter: { async dispose() {} } });
  runtime.roots.set('root', { coordinator: {}, store: { async close() { closes++; throw failure; } } });
  const first = runtime.dispose();
  await assert.rejects(first, error => error === failure);
  assert.equal(runtime.dispose(), first);
  await assert.rejects(runtime.dispose(), error => error === failure);
  assert.equal(closes, 1);
});

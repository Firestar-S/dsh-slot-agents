import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleMonitor } from '../../src/runtime/module-monitor.js';
import { MODULE_FORMAT } from '../../src/module/spec.js';

test('module budgets follow the pinned instance for direct and staged calls, not the owner', () => {
  const limits = { maxRequests: 200, maxDurationMs: 7200000, maxTokens: 500000, stallTimeoutMs: 600000 };
  const record = { rootId: 'root', moduleInstances: ['custom', 'default'].map(id => ({ id,
    module: { format: MODULE_FORMAT, limits: id === 'custom' ? limits : {} } })) };
  const m = new ModuleMonitor(record), call = { ownerId: 'root', instanceId: 'custom', id: 'direct', createdAt: 1 };
  m.register(call);
  m.stageRegistrations([{ ...call, id: 'child' }, { ...call, id: 'other', instanceId: 'default' }])();
  const owner = new ModuleMonitor(structuredClone(record)).forOwner('root');
  for (const taskId of ['direct', 'child']) assert.deepEqual(owner.taskState({ taskId }).budget,
    { maxRequests: 200, maxDurationMs: 7200000, maxTokens: 500000 });
  assert.deepEqual(owner.taskState({ taskId: 'other' }).budget, { maxRequests: 100, maxDurationMs: 3600000, maxTokens: 500000 });
});

test('batch observers retain usage across registration and flush only changed owners', () => {
  const record = { rootId: 'root' }, monitor = new ModuleMonitor(record, { batch: true });
  const call = { id: 'a', ownerId: 'sup', createdAt: 1, status: 'running' };
  monitor.register(call);
  monitor.register({ ...call, id: 'b', ownerId: 'other' });
  monitor.flush();
  const unchanged = record.supervision.other;
  monitor.observe(call, { type: 'tokens', tokens: 27 });
  monitor.observe(call, { type: 'request' });
  assert.equal(monitor.inspect([call], [])[0].tokens, 27);
  monitor.stageRegistrations([{ ...call, id: 'c' }])();
  monitor.stop(call);
  monitor.flush();
  assert.equal(record.supervision.other, unchanged);
  const owner = new ModuleMonitor(structuredClone(record)).forOwner('sup');
  assert.equal(owner.taskState({ taskId: 'a' }).requests, 1);
  assert.equal(owner.taskState({ taskId: 'a' }).tokens, 27);
  assert.equal(owner.taskState({ taskId: 'a' }).stopped, true);
  assert.ok(owner.hasTask('c'));
});

test('native call monitor records usage and restores advisory state without stopping work', () => {
  const record = { rootId: 'root' }, call = { id: 'call-1', ownerId: 'sup', createdAt: 1 };
  const monitor = new ModuleMonitor(record);
  monitor.register(call, { maxTokens: 500000, maxRequests: 1, maxDurationMs: 1000 });
  monitor.observe(call, { type: 'request' });
  const warning = monitor.observe(call, { type: 'tokens', tokens: 600000 });
  assert.equal(warning.level, 'soft');
  assert.equal(monitor.inspect([call], [])[0].advisory.level, 'ok', 'legacy spend estimates are not live warnings');
  assert.equal(monitor.forOwner('sup').taskState({ taskId: call.id }).stopped, false);
  const restored = new ModuleMonitor(structuredClone(record));
  assert.equal(restored.forOwner('sup').taskState({ taskId: call.id }).tokens, 600000);
  monitor.stop(call);
  assert.equal(monitor.observe(call, { type: 'tokens', tokens: 4 }), null);
});

test('missing telemetry remains explicitly incomplete without fabricating counters', () => {
  const monitor = new ModuleMonitor({ rootId: 'root' }), call = { id: 'old-call', ownerId: 'sup', status: 'running' };
  assert.equal(monitor.inspect([call], [])[0].incomplete, true);
  assert.equal(monitor.observe(call, { type: 'request' }).incomplete, true);
  monitor.stop(call);
  assert.equal(monitor.forOwner('sup').listTasks().length, 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleMonitor } from '../../src/runtime/module-monitor.js';

test('native call monitor records usage and restores advisory state without stopping work', () => {
  const record = { rootId: 'root' }, call = { id: 'call-1', ownerId: 'sup', createdAt: 1 };
  const monitor = new ModuleMonitor(record);
  monitor.register(call, { maxTokens: 500000, maxRequests: 1, maxDurationMs: 1000 });
  monitor.observe(call, { type: 'request' });
  const warning = monitor.observe(call, { type: 'tokens', tokens: 600000 });
  assert.equal(warning.level, 'soft');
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

import test from 'node:test';
import assert from 'node:assert/strict';
import { pauseTask, resumeTask, previewCancel, cancelTask, callHeld } from '../../src/runtime/task-control.js';

function fixture() {
  const agent = { id: 'root' };
  const task = { id: 'task-1', state: 'active', createdAt: 1, callIds: ['call-q', 'call-run', 'call-done'], instanceIds: [] };
  const other = { id: 'task-2', state: 'active', createdAt: 2, callIds: [], instanceIds: [] };
  const calls = {
    'call-q': { id: 'call-q', ownerId: 'root', instanceId: 'i', status: 'queued' },
    'call-run': { id: 'call-run', ownerId: 'root', instanceId: 'i', status: 'running' },
    'call-done': { id: 'call-done', ownerId: 'root', instanceId: 'i', status: 'succeeded' },
  };
  let saves = 0;
  const root = {
    id: 'root', agent, record: { moduleCalls: Object.values(calls) },
    context: {
      state: { tasks: [task, other], turns: [], messages: {}, pending: [] },
      task(id) { const value = this.state.tasks.find(item => item.id === id); if (!value) throw new Error('Unknown task'); return value; },
      forCall(id) { return (task.callIds.includes(id) ? [task.id] : []).concat((other.callIds ?? []).includes(id) ? [other.id] : []); },
    },
    registry: {
      callRecord(id) { return calls[id]; },
      cancelQueued(id, ownerId, reason) { const call = calls[id]; assert.equal(ownerId, 'root'); assert.equal(call.status, 'queued'); call.status = 'cancelled'; call.cancelReason = reason; call.finishedAt = 2; },
    },
  };
  const runtime = { root: () => root, serial: async (_id, fn) => fn(), async save() { saves++; }, ctx: { agents: { get: id => id === 'root' ? agent : undefined } } };
  return { root, task, other, calls, runtime, agent, saves: () => saves };
}

test('pause and resume are idempotent, persisted and scoped to the exact task', async () => {
  const h = fixture();
  const paused = await pauseTask(h.runtime, 'root', { taskId: 'task-1', reason: 'review first' }, h.agent);
  assert.equal(paused.paused, true); assert.equal(paused.cancelled, false); assert.equal(h.saves(), 1);
  assert.equal(h.task.control.pausedAt > 0, true); assert.equal(h.task.control.pauseReason, 'review first');
  assert.equal(h.task.lifecycle.at(-1).action, 'paused');
  const again = await pauseTask(h.runtime, 'root', { taskId: 'task-1' }, h.agent);
  assert.equal(again.alreadyPaused, true); assert.equal(h.saves(), 1, 'idempotent pause does not save again');
  const resumed = await resumeTask(h.runtime, 'root', { taskId: 'task-1' }, h.agent);
  assert.equal(resumed.paused, false); assert.equal(h.saves(), 2);
  assert.equal(h.task.control.pausedAt, null); assert.equal(h.task.control.pauseReason, null);
  assert.equal(h.task.lifecycle.at(-1).action, 'resumed');
  const againResume = await resumeTask(h.runtime, 'root', { taskId: 'task-1' }, h.agent);
  assert.equal(againResume.alreadyResumed, true);
  assert.equal(h.other.control, undefined, 'other tasks are untouched');
  await assert.rejects(pauseTask(h.runtime, 'root', { taskId: 'task-1' }, { id: 'other' }), /human-owned/);
});

test('cancel preview classifies queued, in-flight, terminal and shared calls', async () => {
  const h = fixture();
  h.other.callIds = ['call-q'];
  const preview = await previewCancel(h.runtime, 'root', { taskId: 'task-1' }, h.agent);
  assert.equal(preview.cancelled, false); assert.match(preview.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.cancelable.map(item => item.id), []);
  assert.deepEqual(preview.shared.map(item => item.id), ['call-q']);
  assert.deepEqual(preview.inFlight.map(item => item.id), ['call-run']);
  assert.deepEqual(preview.unchanged.map(item => item.id), ['call-done']);
  assert.equal(preview.held, 0, 'a shared queued call is not held while an active owner exists');
  h.task.control = { pausedAt: 1 }; h.other.control = { pausedAt: 2 };
  assert.equal(callHeld(h.root, h.calls['call-q']), true, 'all owners paused means held');
});

test('cancel cancels only safe queued calls, keeps in-flight and leaves the task for explicit archive', async () => {
  const h = fixture();
  await pauseTask(h.runtime, 'root', { taskId: 'task-1', reason: 'before cancel' }, h.agent);
  const preview = await previewCancel(h.runtime, 'root', { taskId: 'task-1' }, h.agent);
  assert.deepEqual(preview.cancelable.map(item => item.id), ['call-q']);
  const result = await cancelTask(h.runtime, 'root', { taskId: 'task-1', expectedHash: preview.fingerprint, reason: 'user stop' }, h.agent);
  assert.equal(result.cancelled, true); assert.deepEqual(result.cancelledCallIds, ['call-q']);
  assert.equal(h.calls['call-q'].status, 'cancelled');
  assert.equal(h.calls['call-run'].status, 'running');
  assert.equal(h.calls['call-done'].status, 'succeeded');
  assert.equal(h.task.control.cancelledAt > 0, true); assert.equal(h.task.control.cancelReason, 'user stop');
  assert.equal(h.task.control.pausedAt, null, 'cancel clears the pause state');
  assert.equal(h.task.lifecycle.at(-1).action, 'cancelled');
  const again = await cancelTask(h.runtime, 'root', { taskId: 'task-1', expectedHash: preview.fingerprint }, h.agent);
  assert.equal(again.alreadyCancelled, true);
  await assert.rejects(pauseTask(h.runtime, 'root', { taskId: 'task-1' }, h.agent), /cancelled/);
});

test('shared queued calls are preserved; stale previews refuse to mutate', async () => {
  const shared = fixture(); shared.other.callIds = ['call-q'];
  const sharedPreview = await previewCancel(shared.runtime, 'root', { taskId: 'task-1' }, shared.agent);
  const sharedResult = await cancelTask(shared.runtime, 'root', { taskId: 'task-1', expectedHash: sharedPreview.fingerprint }, shared.agent);
  assert.deepEqual(sharedResult.preservedCallIds, ['call-q']); assert.equal(shared.calls['call-q'].status, 'queued');

  const stale = fixture();
  const preview = await previewCancel(stale.runtime, 'root', { taskId: 'task-1' }, stale.agent);
  stale.calls['call-q'].status = 'running';
  await assert.rejects(cancelTask(stale.runtime, 'root', { taskId: 'task-1', expectedHash: preview.fingerprint }, stale.agent), /stale/);
  assert.equal(stale.task.control, undefined, 'stale preview does not cancel the task');
});

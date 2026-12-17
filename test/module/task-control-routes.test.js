import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';

function fixture() {
  const agent = { id: 'root' };
  const completed = [];
  const root = {
    id: 'root', agent, coordinator: { role: 'Coordinator', row: { agent } },
    record: { requests: [], deliveries: [], interactions: [], moduleCalls: [
      { id: 'call-q', ownerId: 'root', instanceId: 'i', status: 'queued' },
      { id: 'call-run', ownerId: 'root', instanceId: 'i', status: 'running' },
    ] },
    context: {
      state: { version: 1, tasks: [{ id: 'task-1', state: 'active', createdAt: 1, callIds: ['call-q', 'call-run'], instanceIds: [] }], turns: [], messages: {}, pending: [] },
      task(id) { const value = this.state.tasks.find(item => item.id === id); if (!value) throw new Error('Unknown task'); return value; },
      forCall(id) { return id === 'call-q' || id === 'call-run' ? ['task-1'] : []; },
      forInstance() { return []; },
    },
    registry: {
      callRecord(id) { return this.record?.moduleCalls?.find(call => call.id === id) ?? root.record.moduleCalls.find(call => call.id === id); },
      cancelQueued(id, ownerId, reason) { const call = root.record.moduleCalls.find(item => item.id === id); assert.equal(call.status, 'queued'); call.status = 'cancelled'; call.cancelReason = reason; completed.push(['cancelQueued', id]); return call; },
    },
  };
  let rejection;
  const runtime = {
    roots: new Map([['root', root]]), root: () => root, serial: async (_id, fn) => fn(),
    async save() { completed.push('save'); }, async kick() { completed.push('kick'); },
    ctx: { agents: { get: id => id === 'root' ? agent : undefined } },
  };
  const ctx = { agents: { get: () => agent }, get: () => ({ requestRejection: () => rejection }) };
  async function invoke(operation, { method = 'GET', body, query = '', contentType = 'application/json' } = {}) {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
    req.method = method; req.url = `/plugins/slot-agents/${operation}?rootId=root&${query}`; req.headers = { 'content-type': contentType };
    const res = { headers: {}, setHeader(key, value) { this.headers[key] = value; }, writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(text) { this.body = JSON.parse(text); } };
    await moduleDashboardHandler(ctx, runtime, operation)(req, res);
    return res;
  }
  return { root, agent, runtime, invoke, reject: value => { rejection = value; }, completed };
}

test('task pause/resume routes are human-authenticated POSTs with exact fields and kick after resume', async () => {
  const h = fixture();
  assert.equal((await h.invoke('task-pause')).status, 405);
  assert.equal((await h.invoke('task-pause', { method: 'POST', contentType: 'text/plain', body: {} })).status, 415);
  assert.equal((await h.invoke('task-pause', { method: 'POST', body: { rootId: 'root', taskId: 'task-1', extra: true } })).status, 400);
  h.reject(403); assert.equal((await h.invoke('task-pause', { method: 'POST', body: { rootId: 'root', taskId: 'task-1' } })).status, 403);
  h.reject(undefined);
  const paused = await h.invoke('task-pause', { method: 'POST', body: { rootId: 'root', taskId: 'task-1', reason: 'hold' } });
  assert.equal(paused.status, 200); assert.equal(paused.body.result.paused, true); assert.equal(h.root.context.state.tasks[0].control.pauseReason, 'hold');
  const resumed = await h.invoke('task-resume', { method: 'POST', body: { rootId: 'root', taskId: 'task-1' } });
  assert.equal(resumed.status, 200); assert.equal(resumed.body.result.paused, false);
  assert.ok(h.completed.includes('kick'));
});

test('cancel preview is readonly; cancel requires the exact fingerprint and leaves in-flight calls alone', async () => {
  const h = fixture();
  const preview = await h.invoke('task-cancel-preview', { query: 'taskId=task-1' });
  assert.equal(preview.status, 200); assert.equal(preview.body.taskId, 'task-1');
  assert.match(preview.body.fingerprint, /^[a-f0-9]{64}$/);
  assert.deepEqual(preview.body.cancelable.map(item => item.id), ['call-q']);
  assert.deepEqual(preview.body.inFlight.map(item => item.id), ['call-run']);
  assert.equal((await h.invoke('task-cancel-preview', { query: 'taskId=task-1&query=all' })).status, 400);
  assert.equal((await h.invoke('task-cancel', { method: 'POST', body: { rootId: 'root', taskId: 'task-1', expectedHash: 'f'.repeat(64) } })).status, 409);
  const cancelled = await h.invoke('task-cancel', { method: 'POST', body: { rootId: 'root', taskId: 'task-1', expectedHash: preview.body.fingerprint, reason: 'stop' } });
  assert.equal(cancelled.status, 200); assert.equal(cancelled.body.result.cancelled, true);
  assert.equal(h.root.record.moduleCalls.find(call => call.id === 'call-q').status, 'cancelled');
  assert.equal(h.root.record.moduleCalls.find(call => call.id === 'call-run').status, 'running');
  assert.deepEqual(cancelled.body.result.inFlightCallIds, ['call-run']);
  assert.ok(h.completed.includes('kick'));
});

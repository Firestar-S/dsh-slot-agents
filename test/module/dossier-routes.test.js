import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { moduleDashboardHandler } from '../../src/dashboard/module-server.js';
function fixture() {
  const agent = { id: 'root' }, call = { id: 'call-one', instanceId: 'nested', ownerId: 'supervisor', objective: 'Observed <answer>', status: 'succeeded', result: { outputs: { answer: { kind: 'inline', value: '42' } }, evidence: [], artifacts: [], summary: 'Done' } };
  const root = { id: 'root', agent, coordinator: { row: { agent } }, record: { requests: [], deliveries: [], interactions: [] }, context: { state: { tasks: [{ id: 'task-one', state: 'archived', callIds: [call.id], instanceIds: ['nested'] }] } }, registry: { record: { moduleCalls: [call] }, callRecord(id) { if (id !== call.id) throw new Error('Unknown'); return call; } } };
  const runtime = { roots: new Map([['root', root]]), root: () => root, save() { throw new Error('Readonly'); }, executeTool() { throw new Error('Readonly'); } };
  let rejection;
  const ctx = { agents: { get: () => agent }, get: () => ({ requestRejection: () => rejection }) };
  async function invoke(operation, query = 'taskId=task-one', method = 'GET') {
    const req = Readable.from([]); Object.assign(req, { method, url: `/plugins/slot-agents/${operation}?rootId=root&${query}`, headers: {} });
    const res = { setHeader() {}, writeHead(status) { this.status = status; }, end(text) { this.body = JSON.parse(text); } };
    await moduleDashboardHandler(ctx, runtime, operation)(req, res); return res;
  }
  return { invoke, reject: value => { rejection = value; }, root };
}
test('human dossier route reads archived task and nested call without execution or management escalation', async () => {
  const h = fixture(), before = JSON.stringify(h.root.record);
  const result = await h.invoke('dossier');
  assert.equal(result.status, 200); assert.equal(result.body.calls[0].objective, 'Observed <answer>');
  assert.equal(result.body.coverage.complete, false);
  assert.equal((await h.invoke('dossier', 'callId=other-root-call')).status, 400);
  assert.equal((await h.invoke('dossier', 'taskId=task-one&path=/etc/passwd')).status, 400);
  assert.equal((await h.invoke('dossier', 'taskId=task-one', 'POST')).status, 405);
  assert.equal(JSON.stringify(h.root.record), before);
});
test('exact raw-history route stays authenticated readonly and rejects foreign task and arbitrary query', async () => {
  const h = fixture();
  const result = await h.invoke('task-history');
  assert.equal(result.status, 200); assert.equal(result.body.taskId, 'task-one'); assert.equal(result.body.coverage.complete, false);
  assert.equal((await h.invoke('task-history', 'taskId=other')).status, 400);
  assert.equal((await h.invoke('task-history', 'taskId=task-one&query=all')).status, 400);
  assert.equal((await h.invoke('task-history', 'taskId=task-one&limit=500')).status, 400);
  h.reject(403); assert.equal((await h.invoke('task-history')).status, 403);
});
test('recorded-turn report route preserves readonly task scope and auth', async () => {
  const h = fixture(), response = await h.invoke('task-reports');
  assert.equal(response.status, 200); assert.equal(response.body.taskId, 'task-one'); assert.equal(response.body.coverage.complete, false);
  assert.equal((await h.invoke('task-reports', 'taskId=other')).status, 400);
  assert.equal((await h.invoke('task-reports', 'taskId=task-one&query=all')).status, 400);
  assert.equal((await h.invoke('task-reports', 'taskId=task-one&limit=100')).status, 400);
  const latest = await h.invoke('task-reports', 'taskId=task-one&latest=1');
  assert.equal(latest.status, 200); assert.equal(latest.body.offset, 0); assert.ok(Array.isArray(latest.body.gaps));
  assert.equal((await h.invoke('task-reports', 'taskId=task-one&latest=yes')).status, 400);
  h.reject(403); assert.equal((await h.invoke('task-reports')).status, 403);
});
test('turn report export remains authenticated and exact task-only readonly', async () => {
  const h = fixture(), result = await h.invoke('task-reports-export', 'taskId=task-one&format=json');
  assert.equal(result.status, 200); assert.equal(typeof result.body.content, 'string'); assert.match(result.body.mediaType, /json/);
  assert.equal((await h.invoke('task-reports-export', 'taskId=task-one&format=html')).status, 400);
  assert.equal((await h.invoke('task-reports-export', 'taskId=task-one&callId=call-one')).status, 400);
  assert.equal((await h.invoke('task-reports-export', 'taskId=other')).status, 400);
  h.reject(401); assert.equal((await h.invoke('task-reports-export')).status, 401);
});
test('export returns explicit media and safe filename while retaining auth and format checks', async () => {
  const h = fixture();
  const markdown = await h.invoke('dossier-export', 'callId=call-one&format=markdown');
  assert.equal(markdown.status, 200); assert.equal(markdown.body.filename, 'call-one.md');
  assert.match(markdown.body.mediaType, /text\/markdown/); assert.match(markdown.body.content, /Observed/);
  const json = await h.invoke('dossier-export', 'taskId=task-one&format=json');
  assert.equal(JSON.parse(json.body.content).calls[0].id, 'call-one');
  assert.equal((await h.invoke('dossier-export', 'taskId=task-one&format=html')).status, 400);
  h.reject(401); assert.equal((await h.invoke('dossier')).status, 401);
});

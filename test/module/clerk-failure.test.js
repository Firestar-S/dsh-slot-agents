import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { defaultRootModule } from '../../src/plugin.js';

async function harness(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'module-clerk-'));
  const values = new Map(), followups = [];
  const anchor = { async read(id) { return values.get(id) ?? null; }, async write(id, value) { values.set(id, structuredClone(value)); } };
  const make = options => ({ agent: { id: options.id }, options, async dispose() {} });
  const adapter = { setupExisting: (agent, options) => ({ agent, options, async dispose() {} }), createRole: make, resumeRole: make,
    async followup(row, text) { followups.push({ id: row.agent.id, text }); }, async dispose() {} };
  const agent = { id: 'root', status: 'idle', session: { header: { cwd: workspace } } };
  const ctx = { on() { return () => {}; }, agents: { get: () => undefined }, get: () => ({}) };
  const runtime = new ModuleRuntime(ctx, { adapter, roots: { initialize: (rootId, _a, module) => ModuleStore.initialize({ workspace, rootId, key: 'f'.repeat(64), anchor, module }) } });
  t.after(async () => { await runtime.dispose(); await rm(workspace, { recursive: true, force: true }); });
  await runtime.initialize(agent, defaultRootModule());
  return { runtime, root: runtime.root('root'), followups };
}

test('a Clerk turn without a report fails the query instead of pausing the root', { timeout: 10000 }, async t => {
  const h = await harness(t);
  const clerk = await h.runtime.createRole(h.root, { role: 'Clerk', ownerId: 'root', instanceId: null, position: '__clerk' });
  const delivery = { id: 'delivery-clerk', sessionId: clerk.id, callId: null, assignment: { purpose: 'query', queryId: 'query-1' }, envelope: { payload: { scope: 'skills', query: 'sum' } }, state: 'sent', kind: 'query', payload: { scope: 'skills', query: 'sum' } };
  h.root.record.deliveries.push(delivery);
  h.root.record.queries = [{ id: 'query-1', ownerId: 'root', scope: 'skills', query: 'sum', receipts: [], sources: [] }];
  clerk.busy = true; clerk.assignment = delivery.assignment; clerk.deliveryId = delivery.id; clerk.submitted = false;

  await h.runtime.afterTurn(clerk, { data: { reason: { kind: 'completed' } } });
  // First miss: one reminded re-delivery, no failed query yet.
  assert.equal(h.root.record.paused, false);
  assert.equal(h.root.record.queries[0].status, undefined);
  assert.equal(h.root.record.retries.length, 1);
  const retried = h.root.record.deliveries.filter(item => item.sessionId === clerk.id && item.state === 'sent').at(-1);
  assert.equal(retried.reminder.includes('typed handoff'), true);
  await h.runtime.afterTurn(clerk, { data: { reason: { kind: 'completed' } } });

  assert.equal(h.root.record.paused, false, 'read-only Clerk failure never dead-locks the root');
  assert.equal(h.root.record.deliveries.find(item => item.id === delivery.id).state, 'cancelled');
  assert.equal(h.root.record.queries[0].status, 'failed');
  assert.equal(h.root.record.queries[0].result.status, 'incomplete');
  assert.equal(h.runtime.members.has(clerk.id), false, 'failed Clerk session is retired');
  assert.equal(h.root.record.sessions.some(session => session.id === clerk.id), false);
  assert.match(h.followups.at(-1).text, /clerk-failed/);
  assert.match(h.followups.at(-1).text, /no work was replayed/);
});

test('abandon-delivery unpauses a root stuck on a call-less unconfirmed query', { timeout: 10000 }, async t => {
  const h = await harness(t);
  const clerk = await h.runtime.createRole(h.root, { role: 'Clerk', ownerId: 'root', instanceId: null, position: '__clerk' });
  h.root.record.deliveries.push({ id: 'delivery-stuck', sessionId: clerk.id, callId: null, assignment: { purpose: 'query', queryId: 'query-stuck' }, envelope: {}, state: 'unconfirmed' });
  h.root.record.queries = [{ id: 'query-stuck', ownerId: 'root', scope: 'skills', query: 'sum', receipts: [], sources: [] }];
  h.root.record.paused = true; h.root.record.pauseReason = 'Role turn ended without verified handoff';
  await h.runtime.save(h.root);

  const args = { decision: 'abandon-delivery', deliveryId: 'delivery-stuck', reason: 'Clerk never reported' };
  await assert.rejects(h.runtime.recover(h.root, h.root.coordinator, args), /explicit human decision/);
  const preview = h.runtime.recoveryAdmin.preview(h.root, args);
  const result = await h.runtime.recoveryAdmin.confirm(h.root, args, preview.token);

  assert.equal(result.paused, false);
  assert.equal(h.root.record.paused, false);
  assert.equal(h.root.record.pauseReason, null);
  assert.equal(h.root.record.deliveries.find(item => item.id === 'delivery-stuck').state, 'cancelled');
  assert.equal(h.root.record.queries[0].status, 'failed');
  assert.equal(h.root.record.recoveries.at(-1).externalEffectsRolledBack, false);
  assert.equal(h.root.registry.validate(), true);
});

test('a Clerk that keeps failing the same probe tool is told to hand off instead of looping', { timeout: 15000 }, async t => {
  const h = await harness(t);
  const { ClerkService } = await import('../../src/runtime/clerk-service.js');
  assert.ok(ClerkService);
  const clerk = await h.runtime.createRole(h.root, { role: 'Clerk', ownerId: 'root', instanceId: null, position: '__clerk' });
  h.root.record.queries = [{ id: 'query-probe', ownerId: 'root', scope: 'history', query: 'probe', ids: ['session-x#5'], receipts: [], sources: [] }];
  clerk.busy = true; clerk.assignment = { purpose: 'query', queryId: 'query-probe' }; clerk.submitted = false;
  const tool = clerk.row.options.tools.find(item => item.name === 'clerk_history_read');
  const exec = { agent: clerk.row.agent, signal: new AbortController().signal, concludeTurn() {} };
  const probe = seq => tool.execute({ receiptId: 'forged', sessionId: 'session-x', seq }, exec);
  for (let seq = 1; seq <= 6; seq++) await assert.rejects(probe(seq), e => !/TOOL_DISABLED/.test(e.message));
  for (let i = 0; i < 5; i++) await assert.rejects(probe(9), e => !/TOOL_DISABLED/.test(e.message));
  await assert.rejects(probe(9), /TOOL_DISABLED/);
  assert.equal(clerk.turnToolCalls, 11, 'blocked attempts do not count as executed tools');
  await assert.rejects(probe(10), e => !/TOOL_DISABLED/.test(e.message));
  assert.equal(clerk.turnToolCalls, 12, 'a different target remains available');
});

test('the Clerk service reads an exact addressed id without a search receipt', async () => {
  const { ClerkService } = await import('../../src/runtime/clerk-service.js');
  const service = new ClerkService({});
  const root = { id: 'root',
    record: { queries: [{ id: 'query-exact', scope: 'history', ids: ['session-x#5'], historyReceipts: [] }] },
    history: { readExact: args => ({ exact: args }) } };
  const member = { role: 'Clerk', assignment: { queryId: 'query-exact' } };
  const out = service.historyRead(root, member, { sessionId: 'session-x', seq: 5 });
  assert.deepEqual(out.exact, { sessionId: 'session-x', seq: 5, offset: 0, limit: 4000 });
});

test('a Clerk turn over its tool budget is told to finish instead of probing further', { timeout: 15000 }, async t => {
  const h = await harness(t);
  const clerk = await h.runtime.createRole(h.root, { role: 'Clerk', ownerId: 'root', instanceId: null, position: '__clerk' });
  h.root.record.queries = [{ id: 'query-budget', ownerId: 'root', scope: 'history', query: 'budget', ids: [], receipts: [], sources: [] }];
  clerk.busy = true; clerk.assignment = { purpose: 'query', queryId: 'query-budget' }; clerk.submitted = false;
  clerk.turnToolCalls = 30;
  const tool = clerk.row.options.tools.find(item => item.name === 'clerk_history_read');
  const exec = { agent: clerk.row.agent, signal: new AbortController().signal, concludeTurn() {} };
  await assert.rejects(tool.execute({ receiptId: 'x', sessionId: 'session-x', seq: 1 }, exec), /TURN_TOOL_BUDGET/);
});

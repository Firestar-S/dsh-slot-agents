import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
const errorEvent = { data: { reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'agent has no provider/model' } } } };
test('Host provisioning error is preserved and never retried as a forgotten handoff', async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  await c.invoke('Coordinator', 'instantiate_module', { module: { id: entry.id, revision: entry.revision, hash: entry.hash }, alias: 'failed' });
  const provisioner = c.member('Provisioner');
  await c.runtime.afterTurn(provisioner, errorEvent); await c.drain(c.runtime);
  assert.match(c.root.record.pauseReason, /Provisioner Host error:.*no provider\/model/);
  assert.equal((c.root.record.retries ?? []).length, 0);
  assert.match(c.root.record.deliveries.at(-1).failure, /no provider\/model/);
});
test('Clerk Host error reaches caller with real cause without handoff retry', async t => {
  const c = await conversation(t);
  const query = await c.invoke('Coordinator', 'query_clerk', { scope: 'modules', query: 'team' });
  const clerk = [...c.runtime.members.values()].find(member => member.role === 'Clerk');
  await c.runtime.afterTurn(clerk, errorEvent); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false);
  assert.equal((c.root.record.retries ?? []).length, 0);
  assert.match(c.root.record.queries.find(item => item.id === query.queryId).result.summary, /no provider\/model/);
  assert.match(c.latestFollowup().note, /no provider\/model/);
});

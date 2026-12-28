import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { conversation } from '../support/conversation.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { mockAdapter } from '../support/conversation.js';

async function fixture(t) {
  const c = await conversation(t);
  const { id, revision, hash } = await c.library.latest('modules', 'inspector');
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: { id, revision, hash }, alias: 'independent' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const regular = c.member('Agent', instanceId);
  const run = isolation => c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Evaluate', inputs: { scope: 'neutral' }, ...(isolation ? { isolation } : {}) });
  const witness = callId => c.runtime.members.get(c.root.registry.callRecord(callId).witnessSessionId);
  const submit = async (callId, text) => {
    const member = witness(callId);
    await c.invoke('Agent', 'submit_result', { outputs: { findings: [text] }, summary: 'short' }, { toolRef: { member, entry: member.row.options.tools.find(tool => tool.name === 'submit_result') } });
    await c.invoke('Coordinator', 'accept_output', { callId, decision: 'accept' });
    return c.invoke('Coordinator', 'inspect_call', { callId });
  };
  return { ...c, regular, run, witness, submit };
}

test('actual call pipeline: limited exploration, original results, clean next round, ordinary seat preserved', async t => {
  const c = await fixture(t);
  await writeFile(join(c.workspace, 'approved.txt'), 'line one\nVISIBLE');
  await writeFile(join(c.workspace, 'spoiler.txt'), 'HIDDEN');
  const { callId } = await c.run({ materials: ['approved.txt'] });
  const seat = c.witness(callId), { options } = seat.row;
  assert.notEqual(seat.id, c.regular.id);
  assert.equal(options.explicitContext, true);
  assert.deepEqual(options.nativeTools, []);
  assert.deepEqual(options.tools.map(t => t.name).sort(), ['inspect_assignment', 'material', 'submit_result']);
  assert.deepEqual(options.tools.find(t => t.name === 'material').parameters.properties.operation.enum, ['list','read','search']);
  const invoke = (name, args) => options.tools.find(tool => tool.name === name).execute(args, { name, agent: seat.row.agent, arguments: args });
  const actual = JSON.stringify([options.prompt, seat.row.messages, await invoke('inspect_assignment', {})]);
  assert.match(actual, /neutral/);
  assert.doesNotMatch(actual, /Inspect only the supplied scope|spoiler|HIDDEN/);
  assert.equal(options.canExecute('read', { agent: seat.row.agent, name: 'read' }) === true, false);
  const query = args => invoke('material', args);
  assert.deepEqual((await query({ operation: 'list' })).items.map(v => v.path), ['approved.txt']);
  assert.match((await query({ operation: 'read', path: 'approved.txt' })).text, /VISIBLE/);
  assert.equal((await query({ operation: 'search', query: 'VISIBLE' })).items.length, 1);
  assert.deepEqual((await query({ operation: 'search', query: 'HIDDEN' })).items, []);
  await assert.rejects(query({ operation: 'read', path: 'spoiler.txt' }), e => !/spoiler|HIDDEN/.test(e.message));
  await assert.rejects(query({ operation: 'image', path: 'approved.txt' }), /not authorized/);
  const a = await c.submit(callId, 'FIRST-VERDICT');
  assert.equal(a.resultRefs.length, 1);
  assert.equal(seat.row.disposed, true);
  await assert.rejects(query({ operation: 'list' }));
  const b = await c.run({ resultRefs: a.resultRefs });
  const next = c.witness(b.callId);
  assert.notEqual(next.id, seat.id);
  assert.match(JSON.stringify(next.row.messages), /FIRST-VERDICT/);
  assert.ok(!next.row.options.tools.some(tool => tool.name === 'material'));
  const second = await c.submit(b.callId, 'SECOND-VERDICT');
  const third = await c.run({ resultRefs: [...a.resultRefs, ...second.resultRefs], materials: ['spoiler.txt'] });
  assert.match(JSON.stringify(c.witness(third.callId).row.messages), /FIRST-VERDICT.*SECOND-VERDICT/);
  await c.submit(third.callId, 'THIRD-VERDICT');
  const clean = await c.run({ contextMode: 'explicit' });
  assert.doesNotMatch(JSON.stringify(c.witness(clean.callId).row.messages), /VERDICT|spoiler/);
  await c.submit(clean.callId, 'new');
  const ordinary = await c.run();
  assert.equal(c.witness(ordinary.callId), c.regular);
  assert.ok(c.regular.row.options.nativeTools.includes('read'));
  new ModuleInstances(structuredClone(c.root.record));
});

test('fresh only preserves ordinary role tools; FIFO cannot downgrade isolation or recycle the witness', async t => {
  const c = await fixture(t);
  const first = await c.run({ requireFreshSession: true });
  const seat = c.witness(first.callId);
  assert.ok(seat.row.options.nativeTools.includes('read'));
  assert.equal(seat.row.options.requireFreshSession, true);
  const queued = await c.run({ contextMode: 'explicit' });
  assert.equal(queued.status, 'queued');
  await c.submit(first.callId, 'DO-NOT-INHERIT');
  const next = c.witness(queued.callId);
  assert.notEqual(next.id, seat.id);
  assert.equal(next.row.options.explicitContext, true);
  assert.doesNotMatch(JSON.stringify(next.row.messages), /DO-NOT-INHERIT/);
  await c.submit(queued.callId, 'end');
});

test('invalid materials, substituted result hash and unavailable Host never fall back to ordinary seat', async t => {
  const c = await fixture(t);
  await assert.rejects(c.run({ materials: [] }));
  await assert.rejects(c.run({ materials: ['missing'] }));
  const normal = await c.run();
  const a = await c.submit(normal.callId, 'original');
  await assert.rejects(c.run({ resultRefs: [{ callId: normal.callId, resultHash: '0'.repeat(64) }] }), /hash/i);
  c.adapter.createRole = async () => { throw new Error('Host cannot guarantee isolation'); };
  await assert.rejects(c.run({ contextMode: 'explicit' }), /cannot guarantee/);
  assert.equal(c.root.record.moduleCalls.at(-1).status, 'failed');
  assert.equal(c.regular.row.messages.length, 1);
  assert.equal(a.resultRefs.length, 1);
});

test('cancel immediately revokes material access and closes the isolated seat at turn end', async t => {
  const c = await fixture(t);
  await writeFile(join(c.workspace, 'source.txt'), 'source');
  const { callId } = await c.run({ materials: ['source.txt'] });
  const seat = c.witness(callId);
  await c.runtime.cancelCall(c.root, c.root.coordinator, callId);
  const tool = seat.row.options.tools.find(t => t.name === 'material');
  await assert.rejects(tool.execute({ operation: 'list' }, { name: 'material', agent: seat.row.agent }));
  await c.runtime.afterTurn(seat, { data: { reason: { kind: 'cancelled' } } });
  assert.equal(c.root.registry.callRecord(callId).status, 'cancelled');
  assert.equal(seat.row.disposed, true);
  assert.equal(c.regular.row.disposed, false);
});

test('restore keeps the bound isolated seat and pauses rather than replaying sent work', async t => {
  const c = await fixture(t);
  const { callId } = await c.run({ contextMode: 'explicit' });
  const seat = c.witness(callId);
  const { workspace, rootId, key } = c.root.store;
  const anchor = c.anchor;
  await c.runtime.dispose();
  const adapter = mockAdapter();
  const runtime = new ModuleRuntime({}, { adapter, library: () => c.library,
    roots: { open: () => ModuleStore.open({ workspace, rootId, key, anchor }) } });
  try {
    const status = await runtime.initialize(c.agent, null, { restore: true });
    assert.equal(status.paused, true);
    assert.equal(adapter.rows.get(seat.id).options.explicitContext, true);
    assert.deepEqual(adapter.rows.get(seat.id).options.nativeTools, []);
    assert.deepEqual(adapter.rows.get(seat.id).messages, []);
  } finally { await runtime.dispose(); }
});

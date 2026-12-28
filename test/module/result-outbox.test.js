import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation, drain, mockAdapter } from '../support/conversation.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { ModuleStore } from '../../src/runtime/module-store.js';

async function setup(t) {
  const c = await conversation(t, { seed: false });
  const { id, revision, hash } = await c.library.put('modules', {
    format: 'slot-agents/module', version: 1, id: 'result-leaf', entry: 'worker',
    interface: { inputs: {}, outputs: {} },
    positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] } } },
  });
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: { id, revision, hash }, alias: 'leaf' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const { callId } = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Finish once' });
  const submit = (end = true) => c.invoke('Agent', 'submit_result', { outputs: {}, summary: 'done' }, { instanceId, end });
  return { c, callId, submit };
}

async function reopen(c) {
  await c.runtime.dispose();
  const adapter = mockAdapter();
  const runtime = new ModuleRuntime(c.runtime.ctx, {
    adapter, library: () => c.library,
    roots: { open: rootId => ModuleStore.discover({ workspace: c.workspace, rootId, anchor: c.anchor }) },
  });
  try {
    await runtime.initialize(c.agent, null, { restore: true });
    await drain(runtime);
    return { messages: adapter.messages.map(item => item.value), record: runtime.root('root').store.record };
  } finally { await runtime.dispose(); }
}

test('a failed result commit sends nothing; overlapping successful saves notify once from the committed snapshot', async t => {
  const { c, callId, submit } = await setup(t);
  const { store } = c.root;
  const save = store.save.bind(store);
  store.save = (record, options) => record.notifications?.length ? Promise.reject(new Error('commit failed')) : save(record, options);
  await assert.rejects(submit(), /commit failed/);
  assert.equal(c.followups('module-result').length, 0);
  assert.equal(store.record.notifications, undefined);
  store.save = save;
  const observed = [];
  const followup = c.adapter.followup;
  c.adapter.followup = (row, text) => {
    if (JSON.parse(text).purpose === 'module-result') observed.push(store.record);
    return followup(row, text);
  };
  await Promise.all([c.runtime.save(c.root), c.runtime.save(c.root)]);
  assert.equal(observed.length, 1);
  assert.equal(observed[0].moduleCalls.find(call => call.id === callId).result.summary, 'done');
  assert.equal(observed[0].notifications[0].state, 'pending');
  assert.equal('result' in observed[0].notifications[0], false);
  assert.equal(store.record.notifications[0].state, 'sent');
  assert.deepEqual(c.followups('module-result').map(item => item.callId), [callId]);
});

test('Host failure is durable, does not retry the business call, and reopens with only a result notice', async t => {
  const { c, callId, submit } = await setup(t);
  const followup = c.adapter.followup;
  let attempts = 0;
  c.adapter.followup = (row, text) => {
    if (JSON.parse(text).purpose === 'module-result') { attempts++; throw new Error('Host unavailable'); }
    return followup(row, text);
  };
  assert.equal((await submit()).status, 'succeeded');
  await c.runtime.save(c.root);
  assert.equal(attempts, 1);
  const [notice] = c.root.store.record.notifications;
  assert.equal(notice.state, 'pending');
  assert.equal(notice.lastError, 'Host unavailable');
  assert.equal(c.root.record.paused, false);
  const recovery = () => ModuleStore.needsRecovery({ workspace: c.workspace, rootId: 'root', anchor: c.anchor });
  assert.equal(await recovery(), true);
  const { messages, record } = await reopen(c);
  assert.deepEqual(messages.map(item => [item.purpose, item.callId]), [['module-result', callId]]);
  assert.equal(record.moduleCalls[0].status, 'succeeded');
  assert.equal(record.notifications[0].state, 'sent');
  assert.equal(record.notifications[0].attempts, 2);
  assert.equal(record.notifications[0].lastError, undefined);
  assert.equal(await recovery(), false);
  assert.equal((await reopen(c)).messages.length, 0);
});

test('lost Host receipt can replay only the notice, not the business call', async t => {
  const { c, callId, submit } = await setup(t);
  const { store } = c.root;
  const save = store.save.bind(store);
  store.save = (record, options) => record.notifications?.[0]?.state === 'sent'
    ? Promise.reject(new Error('checkpoint failed')) : save(record, options);
  assert.equal((await submit(false)).status, 'succeeded');
  assert.equal(store.record.notifications[0].state, 'pending');
  assert.deepEqual(c.followups('module-result').map(item => item.callId), [callId]);
  const { messages, record } = await reopen(c);
  assert.deepEqual(messages.filter(item => item.purpose === 'module-result').map(item => item.callId), [callId]);
  assert.equal(record.moduleCalls.length, 1);
  assert.equal(record.moduleCalls[0].status, 'succeeded');
  assert.equal(record.notifications[0].state, 'sent');
  assert.ok(!record.deliveries.some(item => ['sent', 'queued'].includes(item.state)));
});

test('legacy notifications with embedded results are not replayed on restore', async t => {
  const { c, callId, submit } = await setup(t);
  await submit();
  c.root.record.notifications = [{ callId, result: c.root.registry.callRecord(callId).result }];
  await c.runtime.save(c.root);
  const { messages, record } = await reopen(c);
  assert.equal(messages.length, 0);
  assert.equal(record.notifications[0].result.summary, 'done');
});

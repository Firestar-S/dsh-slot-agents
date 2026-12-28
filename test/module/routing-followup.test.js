import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

test('explicit continuation through the public Coordinator tool is scoped, respects pause and does not copy user text into routing cards', async t => {
  const c = await conversation(t, { seed: false });
  const ctx = c.root.context;
  const events = [];
  c.agent.session.snapshotEvents = () => events;
  const emit = (type, data) => {
    const event = { type, data, seq: events.length + 1 };
    events.push(event); ctx.observe(event);
  };
  const begin = turn => {
    emit('turn/start', { turn });
    emit('user/message', { id: `user-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `private-${turn}` }] });
  };
  const entry = await c.library.put('modules', { format: 'slot-agents/module', version: 1, id: 'route-leaf', entry: 'worker',
    interface: { inputs: {}, outputs: {} }, positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] } } } });
  const { id, revision, hash } = entry;
  begin(1);
  const [owner] = ctx.current();
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: { id, revision, hash }, alias: 'leaf' });
  await c.invoke('Provisioner', 'fulfill_provision');
  emit('turn/end', { turn: 1 });
  begin(2);
  const args = { instanceId, objective: 'scoped followup', continuation: true };
  const { callId } = await c.invoke('Coordinator', 'call_module', args);
  assert.deepEqual(ctx.forCall(callId), [owner]);
  assert.deepEqual(ctx.feedbackForCall(callId).map(x => x.messageId), ['user-1', 'user-2']);
  assert.doesNotMatch(JSON.stringify(ctx.state), /private-/);
  emit('turn/end', { turn: 2 });
  begin(3);
  ctx.task(owner).control = { pausedAt: 1 };
  await assert.rejects(c.invoke('Coordinator', 'call_module', args), /paused by the user/);
  assert.deepEqual(ctx.task(owner).callIds, [callId]);
});

test('a request notice resolves its originating call, never an unrelated current task or stale archived owner', async t => {
  const c = await conversation(t, { seed: false });
  const { root, runtime } = c;
  const ctx = root.context;
  const task = id => ({ id, state: 'active', createdAt: 1, callIds: [id], instanceIds: [] });
  ctx.state.tasks.push(task('first'), task('second'));
  ctx.state.turns.push({ id: 1, seqs: [], taskIds: ['second'], ended: false });
  root.record.requests.push({ id: 'req', to: root.id, assignment: { callId: 'first' } });
  c.adapter.followup = () => ({ id: 'receipt' });
  const send = () => runtime.send(root, root.coordinator.row, 'supervisor', { purpose: 'request', requestId: 'req' });
  send(); assert.deepEqual(ctx.state.messages.receipt, ['first']);
  ctx.task('first').state = 'archived';
  send(); assert.deepEqual(ctx.state.messages.receipt, []);
  root.record.requests.pop();
});

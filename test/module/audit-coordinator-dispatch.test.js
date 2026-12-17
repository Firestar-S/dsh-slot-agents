import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { MODULE_ROLE_PROMPTS } from '../../src/module/role-contracts.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
async function tracked(c, name, args) {
  const { member, entry } = c.tool('Coordinator', name);
  let concluded = 0;
  const result = await entry.execute(args, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() { concluded++; } });
  await c.drain(c.runtime);
  assert.notEqual(member.submitted, true, 'Coordinator waiting is not a submitted role assignment');
  return { result, concluded };
}

test('Coordinator prompt forbids direct file work and waits for asynchronous notifications', () => {
  assert.match(MODULE_ROLE_PROMPTS.Coordinator, /不直接读取、搜索或修改文件/);
  assert.match(MODULE_ROLE_PROMPTS.Coordinator, /结束当前回合等待角色通知/);
  assert.doesNotMatch(MODULE_ROLE_PROMPTS.Coordinator, /简单只读问题可直接回答/);
});

test('real Coordinator instantiation, calls and Clerk lookup conclude only after successful dispatch', async t => {
  const c = await conversation(t);
  const module = exact(await c.library.latest('modules', 'supervised-team'));
  const created = await tracked(c, 'instantiate_module', { module, alias: 'waiting' });
  assert.equal(created.concluded, 1);
  await c.invoke('Provisioner', 'fulfill_provision');
  const called = await tracked(c, 'call_module', { instanceId: created.result.instanceId, objective: 'Perform reviewed work' });
  assert.equal(called.concluded, 1);
  const query = await tracked(c, 'query_clerk', { scope: 'modules', query: 'supervised-team' });
  assert.equal(query.concluded, 1);
  assert.ok(query.result.queryId);
});

test('Coordinator retry_instantiation concludes for a new provisioning delivery', async t => {
  const c = await conversation(t);
  const module = exact(await c.library.latest('modules', 'supervised-team'));
  const created = await tracked(c, 'instantiate_module', { module, alias: 'retry' });
  const provisioner = c.member('Provisioner');
  const original = c.root.record.deliveries.find(delivery => delivery.id === provisioner.deliveryId);
  original.state = 'cancelled';
  provisioner.busy = false; provisioner.assignment = null;
  const retried = await tracked(c, 'retry_instantiation', { instanceId: created.result.instanceId });
  assert.equal(retried.concluded, 1);
  await c.invoke('Provisioner', 'fulfill_provision');
});

test('Coordinator read-only system and library tools do not conclude a turn', async t => {
  const c = await conversation(t);
  const module = exact(await c.library.latest('modules', 'supervised-team'));
  for (const [name, args] of [['list_modules', {}], ['inspect_module', { module }], ['check_module', { module }], ['inspect_recovery', {}]]) {
    assert.equal((await tracked(c, name, args)).concluded, 0, name);
  }
  const created = await tracked(c, 'instantiate_module', { module, alias: 'inspect' });
  assert.equal((await tracked(c, 'inspect_instance', { instanceId: created.result.instanceId })).concluded, 0);
});

test('Coordinator dispatch failure does not conclude or change submitted state', async t => {
  const c = await conversation(t);
  const { member, entry } = c.tool('Coordinator', 'call_module');
  let concluded = 0;
  await assert.rejects(entry.execute({ instanceId: 'missing', objective: 'Not dispatched' }, { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() { concluded++; } }));
  assert.equal(concluded, 0);
  assert.notEqual(member.submitted, true);
});

test('Coordinator resolving a real Provisioner request concludes after enqueuing its response', async t => {
  const c = await conversation(t);
  const module = exact(await c.library.latest('modules', 'supervised-team'));
  await tracked(c, 'instantiate_module', { module, alias: 'clarify' });
  const request = await c.invoke('Provisioner', 'submit_request', { reason: 'Confirm approved creation' });
  const resolved = await tracked(c, 'resolve_request', { requestId: request.requestId, decision: 'continue', note: 'Proceed with the approved instance' });
  assert.equal(resolved.concluded, 1);
  assert.equal(resolved.result.status, 'resolved');
  assert.equal(c.root.record.deliveries.at(-1).envelope.header.kind, 'response');
});

test('Coordinator resolve_request concludes only if response dispatch really occurred, not merely a returned status', async () => {
  const runtime = new ModuleRuntime({}, { adapter: {} });
  const root = { id: 'root', record: { enabled: true, paused: false, deliveries: [] } };
  const member = { id: 'root', role: 'Coordinator', row: { agent: {} }, submitted: false };
  runtime.save = async () => {}; runtime.background = () => {};
  const definition = runtime.toolsFor(root, member).find(tool => tool.name === 'resolve_request');
  let concluded = 0;
  const exec = { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() { concluded++; } };
  runtime.executeTool = async () => ({ status: 'resolved' });
  await definition.execute({ requestId: 'already-returned', decision: 'continue' }, exec);
  assert.equal(concluded, 0);
  runtime.executeTool = async () => { root.record.deliveries.push({ state: 'queued' }); return { status: 'resolved' }; };
  await definition.execute({ requestId: 'dispatched', decision: 'continue' }, exec);
  assert.equal(concluded, 1);
  assert.equal(member.submitted, false);
});

test('Coordinator two dispatch tools in the same batch both retain authority', async () => {
  const runtime = new ModuleRuntime({}, { adapter: {} });
  const root = { id: 'root', record: { enabled: true, paused: false, deliveries: [] } };
  const member = { id: 'root', role: 'Coordinator', row: { agent: {} }, submitted: false };
  runtime.save = async () => {}; runtime.background = () => {};
  const tools = runtime.toolsFor(root, member);
  let executed = 0, concluded = 0;
  runtime.executeTool = async () => { executed++; root.record.deliveries.push({ state: 'queued' }); return { status: 'dispatched' }; };
  const exec = { agent: member.row.agent, signal: new AbortController().signal, concludeTurn() { concluded++; } };
  await tools.find(tool => tool.name === 'query_clerk').execute({ scope: 'modules', query: 'first' }, exec);
  await tools.find(tool => tool.name === 'query_clerk').execute({ scope: 'skills', query: 'second' }, exec);
  assert.equal(executed, 2);
  assert.equal(concluded, 2);
  assert.equal(member.submitted, false);
});

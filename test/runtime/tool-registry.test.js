import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/roles.js';
import { MODULE_ROLE_TOOLS, MODULE_TOOL_CONTRACTS } from '../../src/module/role-contracts.js';
import {
  REGISTERED_TOOL_NAMES, HANDOFF_WARN, assertHandoffPayload, dispatchTool, toolLifecycle,
} from '../../src/runtime/tool-registry.js';

const coordinator = { role: ROLE.Coordinator };
const supervisor = { role: ROLE.Supervisor };

test('registration covers the exact role-tool union; the secretary has a separate submission path', async () => {
  const expected = new Set(Object.values(MODULE_ROLE_TOOLS).flat());
  assert.deepEqual(new Set(REGISTERED_TOOL_NAMES), expected);
  for (const name of expected) assert.ok(MODULE_TOOL_CONTRACTS[name]?.parameters, name);
  for (const name of ['submit_secretary_report', 'publish_asset', 'constructor', 'toString', '__proto__']) {
    await assert.rejects(dispatchTool({}, {}, coordinator, name, {}), /not wired yet/);
  }
});

test('budget exemptions do not imply handoff; coordinator dispatch never submits the member', () => {
  const selected = (role, property) => MODULE_ROLE_TOOLS[role].filter(name => toolLifecycle(role, name)[property]).sort();
  assert.deepEqual(selected(ROLE.Coordinator, 'handoff'), []);
  assert.deepEqual(selected(ROLE.Coordinator, 'coordinatorDispatch'), [
    'instantiate_module', 'retry_instantiation', 'call_module', 'promote_queued_call', 'query_clerk', 'ask_secretary', 'resolve_request',
  ].sort());
  assert.deepEqual(selected(ROLE.Supervisor, 'handoff'), [
    'instantiate_module', 'retry_instantiation', 'call_module', 'query_clerk', 'resolve_request', 'call_children',
    'submit_plan', 'revise_work', 'submit_report', 'submit_request',
  ].sort());
  for (const role of [ROLE.Reviewer, ROLE.Provisioner, ROLE.Agent, ROLE.Clerk]) {
    assert.deepEqual(selected(role, 'coordinatorDispatch'), []);
    assert.deepEqual(selected(role, 'handoff'), selected(role, 'finish').filter(name => name !== 'inspect_assignment'));
  }
  assert.deepEqual(REGISTERED_TOOL_NAMES.filter(name => toolLifecycle(ROLE.Agent, name).finish).sort(), [
    'submit_result', 'submit_review', 'submit_report', 'submit_request', 'submit_clerk_report', 'fulfill_provision', 'inspect_assignment',
  ].sort());
});

test('handoff uses UTF-8 JSON bytes with inclusive ceilings, per-tool guidance and no cap on ordinary reads', () => {
  const payload = length => ({ text: '中' + 'a'.repeat(length - Buffer.byteLength(JSON.stringify({ text: '中' }))) });
  assert.equal(HANDOFF_WARN, 8192);
  assert.equal(assertHandoffPayload('submit_plan', payload(8191)), null);
  assert.equal(assertHandoffPayload('submit_plan', payload(8192)), 8192);
  assert.equal(assertHandoffPayload('inspect_call', payload(65536)), null);
  for (const [name, kib, hint] of [
    ['submit_plan', 16, /input.childCallIds/], ['submit_result', 32, /summarize the evidence/],
    ['submit_report', 16, /reportPath/], ['call_children', 16, /reduce the number/],
    ['accept_work', 8, /cite the taskId/], ['accept_output', 4], ['revise_work', 16], ['submit_review', 16],
    ['fulfill_provision', 16], ['submit_clerk_report', 16],
  ]) {
    const limit = kib * 1024;
    assert.equal(assertHandoffPayload(name, payload(limit)), limit >= HANDOFF_WARN ? limit : null);
    assert.throws(() => assertHandoffPayload(name, payload(limit + 1)), error => {
      assert.match(error.message, /HANDOFF_TOO_LARGE/);
      assert.match(error.message, hint ?? /Reference settled results/);
      return true;
    });
  }
});

test('user brake blocks only new Coordinator work, not ongoing handoffs or answering requests', async () => {
  const root = { record: { userPaused: true } };
  for (const name of ['instantiate_module', 'retry_instantiation', 'call_module', 'promote_queued_call', 'query_clerk', 'ask_secretary', 'reactivate_group']) {
    await assert.rejects(dispatchTool({}, root, coordinator, name, {}), /paused by the user/);
  }
  assert.equal(await dispatchTool({ resolveRequest: () => 'answer' }, root, coordinator, 'resolve_request', {}), 'answer');
  assert.equal(await dispatchTool({ queryClerk: () => 'continue' }, root, supervisor, 'query_clerk', {}), 'continue');
  await assert.rejects(dispatchTool({}, root, supervisor, 'select_task', {}), /Only Coordinator/);
});

test('new calls use the current focus, not instance history; mixed owners keep a shared call eligible', async () => {
  const tasks = { paused: { id: 'paused', control: { pausedAt: 1 } }, cancelled: { id: 'cancelled', control: { cancelledAt: 1 } }, active: { id: 'active' } };
  const root = { record: {}, context: {
    current: () => ['paused', 'active'], forInstance: id => [id], forCall: id => [id], task: id => tasks[id],
  } };
  const ports = { admit: (run, ids) => ({ value: run(), ids }), call: args => args.instanceId, promote: args => args.callId };
  assert.deepEqual(await dispatchTool(ports, root, coordinator, 'call_module', { instanceId: 'paused' }), { value: 'paused', ids: undefined });
  for (const name of ['reactivate_group', 'retry_instantiation']) {
    await assert.rejects(dispatchTool(ports, root, coordinator, name, { instanceId: 'paused' }), /Task paused is paused/);
  }
  await assert.rejects(dispatchTool(ports, root, coordinator, 'promote_queued_call', { callId: 'cancelled' }), /was cancelled/);
  assert.deepEqual(await dispatchTool(ports, root, coordinator, 'promote_queued_call', { callId: 'active' }), { value: 'active', ids: ['active'] });
});

test('bound operations need only their own port, with no Runtime or global fallback', async () => {
  for (const [name, port] of Object.entries({
    call_children: 'callChildren', accept_work: 'acceptWork', submit_plan: 'plan', revise_work: 'reviseWork',
    inspect_artifact: 'inspectArtifact', submit_review: 'review', submit_result: 'result', submit_report: 'report',
    submit_request: 'submitRequest', resolve_request: 'resolveRequest', recover_root: 'recover', query_clerk: 'queryClerk',
    clerk_search: 'clerkSearch', clerk_task_search: 'clerkTaskSearch', clerk_task_read: 'clerkTaskRead',
    clerk_read: 'clerkRead', clerk_history_read: 'clerkHistoryRead', submit_clerk_report: 'clerkReport',
  })) {
    const args = { value: name };
    const role = Object.keys(MODULE_ROLE_TOOLS).find(role => MODULE_ROLE_TOOLS[role].includes(name) && (name !== 'query_clerk' || role === ROLE.Supervisor));
    assert.equal(await dispatchTool({ [port]: input => input }, {}, { role }, name, args), args, name);
  }
  const args = { callId: 'c', reason: 'done' };
  assert.deepEqual(await dispatchTool({ cancelCall: (...values) => values }, {}, supervisor, 'cancel_call', args), ['c', 'done']);
  assert.deepEqual(await dispatchTool({ provision: (...values) => values }, {}, { role: ROLE.Provisioner }, 'fulfill_provision', {}), []);
});

test('ownership failures allow only Coordinator descendant projections; diagnostics are detached and scoped', async () => {
  const call = { id: 'c', instanceId: 'i', status: 'running' };
  const instance = { id: 'i', alias: 'a', status: 'idle', bindings: {}, activeCallIds: [] };
  const owned = value => (_id, owner) => { if (owner) throw new Error('ownership mismatch'); return value; };
  const root = { record: { moduleCalls: [call], retries: [{ callId: 'c' }, { callId: 'other' }] },
    registry: { callRecord: owned(call), inspect: owned(instance), instance: () => instance } };
  const ports = { ownerId: 'root', descendantOfRoot: () => true, instanceSessions: () => [{ id: 'a', role: ROLE.Agent, transcript: 'private' }] };
  const args = { callId: call.id, instanceId: instance.id };
  await assert.rejects(dispatchTool(ports, root, supervisor, 'inspect_call', args), /ownership/);
  await assert.rejects(dispatchTool(ports, root, coordinator, 'inspect_instance', args), /ownership/);
  call.status = 'succeeded';
  const view = await dispatchTool(ports, root, coordinator, 'inspect_call', args);
  assert.deepEqual(view.diagnostics.retries, [{ callId: 'c' }]);
  view.diagnostics.retries[0].callId = 'changed';
  assert.equal(root.record.retries[0].callId, 'c');
  const descendant = await dispatchTool(ports, root, coordinator, 'inspect_instance', args);
  assert.equal(descendant.descendants, true);
  assert.equal(descendant.roster.agents[0].id, 'a');
  assert.doesNotMatch(JSON.stringify(descendant), /private/);
  ports.descendantOfRoot = () => false;
  await assert.rejects(dispatchTool(ports, root, coordinator, 'inspect_call', args), /ownership/);
  await assert.rejects(dispatchTool(ports, root, coordinator, 'inspect_instance', args), /ownership/);
});

test('resume refreshes stall tracking and omits stale fields from both live data and returned JSON', async () => {
  const call = { id: 'c', status: 'paused', stall: true, prePauseStatus: 'running', stallAdvisedAt: 1 };
  let resets = 0;
  const root = { registry: {
    callRecord: (id, owner) => { assert.deepEqual([id, owner], ['c', 'owner']); return call; },
    transition: (id, owner, status) => { call.status = status; return { ...call }; },
  }, monitor: { resetStall: value => { assert.equal(value, call); resets++; } } };
  const result = await dispatchTool({ ownerId: 'owner' }, root, coordinator, 'resume_call', { callId: 'c' });
  assert.deepEqual(result, { id: 'c', status: 'running' });
  assert.deepEqual(call, result);
  assert.equal(resets, 1);
});

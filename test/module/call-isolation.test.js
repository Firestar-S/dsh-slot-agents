import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE } from '../../src/core/roles.js';
import { MODULE_TOOL_CONTRACTS } from '../../src/module/role-contracts.js';
import { validatePortValue } from '../../src/module/ports.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { CallService } from '../../src/runtime/call-service.js';
import { CallQueue } from '../../src/runtime/call-queue.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { sha256 } from '../../src/store/canonical.js';

const owner = 'coordinator', member = { role: ROLE.Coordinator };
function setup({ inputs = {}, bindings = {}, allow = ['grep'], deny = [], supervised = false } = {}) {
  const record = {}, registry = new ModuleInstances(record);
  const module = supervised ? createSupervisedModuleSpec() : {
    ...createSupervisedModuleSpec(), entry: 'reader', interface: { inputs },
    positions: { reader: { role: ROLE.Agent, tools: { allow, deny } } },
  };
  const { id: instanceId } = registry.instantiate({ ownerId: owner, alias: 'demo', module, bindings });
  const root = { registry, record, monitor: { register() {}, stop() {} }, ledger: {} };
  const service = new CallService({ owner: () => owner, compileCapabilities: () => ({ request: {} }),
    projectInputs: (...args) => args.at(-1), assertChildCallCapacity() {}, task: () => ({ id: 'task' }) });
  const spec = { instanceId, objective: 'read' };
  const prepare = (isolation, values) => service.prepareCall(root, member, { ...spec, isolation, inputs: values });
  return { root, registry, service, spec, prepare };
}

test('single and batch calls expose the same optional isolation contract', () => {
  const single = MODULE_TOOL_CONTRACTS.call_module.parameters;
  assert.ok(single.properties.isolation);
  assert.ok(!single.required.includes('isolation'));
  assert.deepEqual(MODULE_TOOL_CONTRACTS.call_children.parameters.properties.calls.items.properties.isolation, single.properties.isolation);
  const spec = { instanceId: 'instance', objective: 'read', isolation: { materials: ['data'], resultRefs: [{ callId: 'source' }] } };
  validatePortValue({ type: 'object', schema: single }, spec);
  validatePortValue({ type: 'object', schema: MODULE_TOOL_CONTRACTS.call_children.parameters }, { calls: [spec] });
});

test('explicit isolation is normalized before projection; fresh alone does not suppress grants', async () => {
  const { prepare } = setup();
  const policy = { materials: ['./data/', 'data'] };
  const prepared = await prepare(policy);
  policy.materials[0] = 'other';
  assert.deepEqual(prepared.projected.isolation, { contextMode: 'explicit', requireFreshSession: true, materials: ['data'] });
  assert.equal(prepared.projected.readOnly, true);
  assert.equal((await prepare({ requireFreshSession: true })).readOnly, false);
  assert.equal((await prepare()).isolation, undefined);
  for (const invalid of [null, {}, [], { extra: true }, { requireFreshSession: false }, { contextMode: 'default' },
    { materials: [] }, { materials: ['../private'] }, { resultRefs: [] }]) await assert.rejects(prepare(invalid));
  await assert.rejects(setup({ supervised: true }).prepare({ requireFreshSession: true }), /Agent entry/);
  await assert.rejects(setup({ deny: ['grep'] }).prepare({ materials: ['data'] }), /declared/);
});

test('explicit calls reject automatic and indirect inputs before resolving any document', async () => {
  const policy = { contextMode: 'explicit' };
  const { prepare } = setup({ inputs: { label: { type: 'text', default: 'old' } } });
  await assert.rejects(prepare(policy), /inline/);
  assert.equal((await prepare(policy, { label: 'neutral' })).readOnly, true);
  await assert.rejects(setup({ inputs: { doc: { type: 'document' } } }).prepare(policy, { doc: { id: 'known', revision: 1, hash: 'f'.repeat(64) } }), /inline/);
  await assert.rejects(setup({ inputs: { label: { type: 'text', binding: 'instance' } }, bindings: { label: 'old' } }).prepare(policy), /inline/);
});

test('accepted result is pinned before queuing, survives recovery without copying the body, and cannot be promoted', async () => {
  const { root, registry, service, spec } = setup();
  const source = registry.beginCall(spec.instanceId, owner, spec);
  registry.bindTask(source.id, 'source');
  registry.transition(source.id, owner, 'running');
  registry.complete(source.id, { outputs: {}, summary: 'original content' });
  registry.accept(source.id, owner, 'accept');
  const call = registry.callRecord(source.id);
  call.witnessSessionId = 'reader';
  root.ledger.getTask = () => ({ id: 'source', status: 'completed', ownerId: owner, dispatch: { agentId: 'reader' }, result: call.result,
    definition: { target: { role: ROLE.Agent }, context: { instanceId: call.instanceId, callId: call.id, contractHash: call.contractHash } } });
  registry.beginCall(spec.instanceId, owner, spec);
  const queued = await service.call(root, member, { ...spec, isolation: { resultRefs: [{ callId: source.id }] } });
  const saved = new ModuleInstances(structuredClone(root.record)).callRecord(queued.callId);
  assert.equal(saved.status, 'queued');
  assert.equal(saved.readOnly, true);
  assert.deepEqual(saved.isolation.resultRefs, [{ callId: source.id, resultHash: sha256(call.result) }]);
  assert.ok(!JSON.stringify(saved).includes('original content'));
  await assert.rejects(new CallQueue({ owner: () => owner }).promote(root, member, queued), /Cannot promote/);
  for (const mutate of [c => delete c.isolation, c => delete c.readOnly, c => delete c.isolation.resultRefs[0].resultHash,
    c => { c.isolation.materials = ['other']; }, c => { c.isolation.resultRefs[0].result = 'fake'; }]) {
    const record = structuredClone(root.record);
    mutate(record.moduleCalls.at(-1));
    assert.throws(() => new ModuleInstances(record));
  }
});

test('a failure creating a top-level isolated Agent cancels its task and releases its slot', async () => {
  const { root, service, spec, registry } = setup();
  const cancelled = [];
  root.ledger.cancelTask = id => cancelled.push(id);
  service.ports.startEntryCall = () => { throw new Error('no host session'); };
  await assert.rejects(service.call(root, member, { ...spec, isolation: { contextMode: 'explicit' } }), /no host session/);
  assert.equal(root.record.moduleCalls[0].status, 'failed');
  assert.deepEqual(cancelled, ['task']);
  assert.equal(registry.instance(spec.instanceId).status, 'idle');
  registry.validate();
});

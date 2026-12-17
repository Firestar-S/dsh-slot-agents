import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { canonical, sha256 } from '../../src/store/canonical.js';
const spec = () => ({ ...createSupervisedModuleSpec({ id: 'check' }), interface: { inputs: { protocol: { type: 'text', binding: 'instance' }, count: { type: 'integer', default: 2 } }, outputs: { verdict: { type: 'enum', enum: ['pass', 'fail'] } } } });
const setup = () => { const record = {}; let n = 0; return { record, registry: new ModuleInstances(record, { id: () => String(++n), now: () => n }) }; };
const create = registry => registry.instantiate({ ownerId: 'sup', ownerGroupId: 'group', alias: 'a', module: spec(), bindings: { protocol: 'I2C' } });
test('same owner may create two instances of one definition with independent calls', () => {
  const { registry } = setup();
  const a = create(registry);
  const b = registry.instantiate({ ownerId: 'sup', alias: 'b', module: spec(), bindings: { protocol: 'UART' } });
  assert.notEqual(a.id, b.id);
  assert.throws(() => create(registry), /alias/);
  const call = registry.beginCall(a.id, 'sup', { objective: 'check' });
  assert.equal(call.inputs.protocol.value, 'I2C');
  assert.equal(call.inputs.count.value, 2);
  assert.equal(registry.instance(b.id).bindings.protocol.value, 'UART');
  assert.throws(() => registry.beginCall(a.id, 'other', { objective: 'x' }), /ownership/);
  assert.equal(registry.instance(a.id).status, 'busy');
  const queued = registry.beginCall(a.id, 'sup', { objective: 'queued behind the active call' });
  assert.equal(queued.status, 'queued');
  assert.deepEqual(registry.instance(a.id).queuedCallIds, [queued.id]);
});
test('a second call queues without mutating the active call', () => {
  const { record, registry } = setup(); const a = create(registry);
  const first = registry.beginCall(a.id, 'sup', { objective: 'first' });
  registry.transition(first.id, 'sup', 'running');
  const second = registry.beginCall(a.id, 'sup', { objective: 'second' });
  assert.equal(second.status, 'queued');
  assert.deepEqual(registry.instance(a.id).activeCallIds, [first.id]);
  assert.deepEqual(registry.instance(a.id).queuedCallIds, [second.id]);
  assert.equal(registry.instance(a.id).status, 'busy');
  assert.equal(new ModuleInstances(record).validate(), true);
});
test('one group runs one top-level call at a time; the next starts only after completion', () => {
  const { record, registry } = setup(); const a = create(registry);
  const first = registry.beginCall(a.id, 'sup', { objective: 'first' });
  const second = registry.beginCall(a.id, 'sup', { objective: 'second' });
  const instance = registry.instance(a.id);
  assert.equal(first.status, 'validating');
  assert.equal(second.status, 'queued');
  assert.deepEqual(instance.activeCallIds, [first.id]);
  assert.deepEqual(instance.queuedCallIds, [second.id]);
  assert.equal(instance.status, 'busy');
  assert.equal(registry.dequeueEligible(a.id, () => true), null, 'a busy group cannot start a second call');
  registry.transition(first.id, 'sup', 'running');
  registry.complete(first.id, { outputs: { verdict: 'pass' } });
  registry.accept(first.id, 'sup', 'accept');
  const next = registry.dequeueEligible(a.id, () => true);
  assert.equal(next.id, second.id);
  assert.deepEqual(instance.activeCallIds, [second.id]);
  assert.deepEqual(instance.queuedCallIds, []);
  assert.equal(new ModuleInstances(record).validate(), true);
});
test('additional calls queue behind the active call', () => {
  const { registry } = setup(); const a = create(registry);
  const first = registry.beginCall(a.id, 'sup', { objective: 'first' });
  const second = registry.beginCall(a.id, 'sup', { objective: 'second' });
  const third = registry.beginCall(a.id, 'sup', { objective: 'third' });
  assert.equal(first.status, 'validating');
  assert.equal(second.status, 'queued');
  assert.equal(third.status, 'queued');
  assert.equal(registry.instance(a.id).activeCallIds.length, 1);
  assert.deepEqual(registry.instance(a.id).queuedCallIds, [second.id, third.id]);
  assert.equal(registry.instance(a.id).status, 'busy');
});
test('validator rejects duplicate, unsorted, multi-active, mismatched and inconsistent active-call arrays', () => {
  const { record, registry } = setup(); const a = create(registry);
  const first = registry.beginCall(a.id, 'sup', { objective: 'first' });
  const second = registry.beginCall(a.id, 'sup', { objective: 'second' });
  const change = (mutate, pattern) => {
    const broken = structuredClone(record); mutate(broken.moduleInstances[0], broken);
    assert.throws(() => new ModuleInstances(broken), pattern);
  };
  change(instance => { instance.activeCallIds = [first.id, first.id]; }, /duplicates/);
  change(instance => { instance.activeCallIds = [first.id, 'zzz-call'].sort(); }, /one-active-call|mismatch/);
  change(instance => { instance.activeCallIds = []; }, /mismatch/);
  change(instance => { instance.status = 'idle'; }, /busy state/);
  change(instance => { delete instance.activeCallIds; }, /must be an array/);
  // A hand-edited record cannot smuggle a second active call past the invariant.
  const broken = structuredClone(record);
  broken.moduleCalls.find(call => call.id === second.id).status = 'validating';
  delete broken.moduleCalls.find(call => call.id === second.id).queuedAt;
  broken.moduleInstances[0].queuedCallIds = [];
  broken.moduleInstances[0].activeCallIds = [first.id, second.id].sort();
  assert.throws(() => new ModuleInstances(broken), /one-active-call invariant/);
});
test('each repeat call is new; old completed task stays closed and outputs are call-specific', () => {
  const { record, registry } = setup(); const a = create(registry);
  const first = registry.beginCall(a.id, 'sup', { objective: 'first' });
  registry.bindTask(first.id, 'task-1'); registry.transition(first.id, 'sup', 'running');
  registry.complete(first.id, { outputs: { verdict: 'fail' } });
  assert.throws(() => registry.output(first.id), /not consumable/);
  registry.accept(first.id, 'sup', 'accept');
  const second = registry.beginCall(a.id, 'sup', { objective: 'second' });
  assert.notEqual(first.id, second.id); assert.notEqual(first.contractHash, second.contractHash);
  assert.equal(registry.output(first.id).outputs.verdict.value, 'fail');
  assert.throws(() => registry.complete(first.id, { outputs: { verdict: 'pass' } }), /late/);
  assert.deepEqual(new ModuleInstances(record).instance(a.id).activeCallIds, [second.id]);
});
test('invalid output never completes a call and instance bindings cannot be overwritten', () => {
  const { registry } = setup(); const a = create(registry);
  assert.throws(() => registry.beginCall(a.id, 'sup', { objective: 'x', inputs: { protocol: 'QSPI' } }), /instance/);
  const call = registry.beginCall(a.id, 'sup', { objective: 'x' }); registry.transition(call.id, 'sup', 'running');
  assert.throws(() => registry.complete(call.id, { outputs: { verdict: 'unknown' } }), /enum|value/);
  assert.equal(registry.instance(a.id).status, 'busy');
  assert.throws(() => registry.retire(a.id, 'sup'), /active/);
  registry.transition(call.id, 'sup', 'cancel-requested'); registry.transition(call.id, 'sup', 'cancelled');
  registry.retire(a.id, 'sup');
  assert.equal(registry.instance(a.id).status, 'retired');
  assert.throws(() => registry.beginCall(a.id, 'sup', { objective: 'x' }), /retired/);
});
test('recovery rejects orphan, duplicated or inconsistent active identities', () => {
  const { record, registry } = setup(); const a = create(registry);
  const call = registry.beginCall(a.id, 'sup', { objective: 'x' });
  const broken = structuredClone(record); broken.moduleInstances[0].activeCallIds = [];
  assert.throws(() => new ModuleInstances(broken), /mismatch/);
  const orphan = structuredClone(record); orphan.moduleCalls[0].instanceId = 'missing';
  assert.throws(() => new ModuleInstances(orphan), /identity/);
  const duplicate = structuredClone(record); duplicate.moduleCalls.push({ ...duplicate.moduleCalls[0], id: `${call.id}-2` });
  assert.throws(() => new ModuleInstances(duplicate), /Concurrent/);
});

const rehashCall = call => {
  call.contractHash = sha256({ instanceId: call.instanceId, callId: call.id, moduleRef: call.moduleRef,
    definitionHash: call.definitionHash, bindingsHash: call.bindingsHash, objective: call.objective, inputs: call.inputs,
    constraints: call.constraints, acceptance: call.acceptanceCriteria, outputContract: call.outputContract });
};

test('recovery verifies normalized definitions, instance bindings and copied call contracts', () => {
  const { record, registry } = setup();
  const instance = create(registry);
  registry.beginCall(instance.id, 'sup', { objective: 'check' });
  const changes = [
    data => { data.moduleInstances[0].definitionHash = '0'.repeat(64); },
    data => { data.moduleInstances[0].module.title = 'tampered'; },
    data => { data.moduleInstances[0].bindingsHash = '0'.repeat(64); },
    data => { data.moduleInstances[0].bindings.protocol.value = 'tampered'; },
    data => { data.moduleCalls[0].definitionHash = '0'.repeat(64); rehashCall(data.moduleCalls[0]); },
    data => { data.moduleCalls[0].bindingsHash = '0'.repeat(64); rehashCall(data.moduleCalls[0]); },
    data => { data.moduleCalls[0].outputContract = {}; rehashCall(data.moduleCalls[0]); },
    data => { data.moduleCalls[0].contractHash = '0'.repeat(64); },
    data => { data.moduleCalls[0].objective = 'different'; },
    data => { data.moduleCalls[0].inputs.protocol.value = 'UART'; rehashCall(data.moduleCalls[0]); },
    data => { delete data.moduleCalls[0].inputs.protocol; rehashCall(data.moduleCalls[0]); },
    data => { delete data.moduleCalls[0].inputs.count; rehashCall(data.moduleCalls[0]); },
    data => { data.moduleCalls[0].inputs.count = { kind: 'inline', value: 'not-integer' }; rehashCall(data.moduleCalls[0]); },
    data => { data.moduleCalls[0].inputs.extra = { kind: 'inline', value: true }; rehashCall(data.moduleCalls[0]); },
    data => { data.moduleCalls[0].ownerId = 'another-owner'; },
    data => { data.moduleCalls[0].moduleRef = { id: 'check', revision: 1, hash: 'a'.repeat(64) }; rehashCall(data.moduleCalls[0]); },
  ];
  for (const change of changes) {
    const broken = structuredClone(record); change(broken);
    assert.throws(() => new ModuleInstances(broken));
  }
  // canonical cloning reorders object keys; equality must not depend on insertion.
  assert.equal(new ModuleInstances(JSON.parse(canonical(record))).validate(), true);
});

test('required inputs are enforced in the correct phase before mutating registry', () => {
  const { record, registry } = setup();
  const module = spec();
  module.interface.inputs.protocol.required = true;
  module.interface.inputs.count = { type: 'integer', required: true };
  assert.throws(() => registry.instantiate({ ownerId: 'sup', alias: 'missing', module }), /required/);
  assert.equal(record.moduleInstances.length, 0);
  const instance = registry.instantiate({ ownerId: 'sup', alias: 'required', module, bindings: { protocol: 'I2C' } });
  const before = canonical(record);
  for (const options of [{ objective: 'check' }, { objective: 'check', inputs: { count: 'bad' } }, { objective: 'check', inputs: { count: 2, protocol: 'UART' } }, { objective: 'check', inputs: { count: 2 }, constraints: [() => {}] }]) {
    assert.throws(() => registry.beginCall(instance.id, 'sup', options));
    assert.equal(canonical(record), before);
  }
  const call = registry.beginCall(instance.id, 'sup', { objective: 'check', inputs: { count: 2 } });
  const broken = structuredClone(record); delete broken.moduleCalls[0].inputs.count; rehashCall(broken.moduleCalls[0]);
  assert.throws(() => new ModuleInstances(broken), /required/);
  registry.transition(call.id, 'sup', 'running');
  const activeBefore = canonical(record);
  assert.throws(() => registry.complete(call.id, { outputs: {}, evidence: [() => {}] }));
  assert.equal(canonical(record), activeBefore);
});

test('successful output recovery validates result and acceptance while pending success remains valid', () => {
  const { record, registry } = setup();
  const module = spec(); module.interface.outputs.verdict.required = true;
  const instance = registry.instantiate({ ownerId: 'sup', alias: 'outputs', module });
  const call = registry.beginCall(instance.id, 'sup', { objective: 'check' });
  registry.transition(call.id, 'sup', 'running');
  registry.complete(call.id, { outputs: { verdict: 'pass' }, evidence: ['checked'] });
  assert.equal(new ModuleInstances(record).callRecord(call.id).acceptance, 'pending');
  for (const change of [
    data => { data.moduleCalls[0].result.outputs.verdict.value = 'unknown'; },
    data => { delete data.moduleCalls[0].result.outputs.verdict; },
    data => { data.moduleCalls[0].result.outputs.extra = { kind: 'inline', value: true }; },
    data => { data.moduleCalls[0].result.status = 'failed'; },
    data => { data.moduleCalls[0].result.evidence = 'not-array'; },
    data => { data.moduleCalls[0].acceptance = 'accepted'; },
    data => { data.moduleCalls[0].acceptedAt = 12; },
    data => { delete data.moduleCalls[0].finishedAt; },
  ]) {
    const broken = structuredClone(record); change(broken);
    assert.throws(() => new ModuleInstances(broken));
  }
  registry.accept(call.id, 'sup', 'reject', 'needs another pass');
  assert.equal(new ModuleInstances(record).callRecord(call.id).acceptance, 'rejected');
});

test('creating instances have no calls and busy/terminal state cannot be forged', () => {
  const { record, registry } = setup(); const instance = create(registry);
  registry.instance(instance.id).status = 'creating';
  assert.equal(new ModuleInstances(record).validate(), true);
  assert.throws(() => registry.beginCall(instance.id, 'sup', { objective: 'check' }), /busy/);
  registry.instance(instance.id).status = 'idle';
  const call = registry.beginCall(instance.id, 'sup', { objective: 'check' });
  for (const change of [
    data => { data.moduleInstances[0].status = 'creating'; },
    data => { data.moduleInstances[0].status = 'retired'; data.moduleInstances[0].retiredAt = 3; data.moduleInstances[0].retirementReason = 'done'; },
    data => { data.moduleCalls[0].finishedAt = 3; },
    data => { data.moduleCalls[0].result = { outputs: {} }; },
    data => { data.moduleCalls[0].acceptance = 'accepted'; },
  ]) {
    const broken = structuredClone(record); change(broken);
    assert.throws(() => new ModuleInstances(broken));
  }
  registry.transition(call.id, 'sup', 'cancelled');
  assert.equal(new ModuleInstances(record).validate(), true);
});

test('duplicate generated ids fail before mutation and malformed ownership is rejected', () => {
  const record = {}; const registry = new ModuleInstances(record, { id: () => 'constant', now: () => 1 });
  const first = registry.instantiate({ ownerId: 'sup', alias: 'first', module: spec() });
  const before = canonical(record);
  assert.throws(() => registry.instantiate({ ownerId: 'sup', alias: 'second', module: spec() }), /Duplicate/);
  assert.equal(canonical(record), before);
  const call = registry.beginCall(first.id, 'sup', { objective: 'check' });
  registry.transition(call.id, 'sup', 'cancelled');
  const after = canonical(record);
  assert.throws(() => registry.beginCall(first.id, 'sup', { objective: 'again' }), /Duplicate/);
  assert.equal(canonical(record), after);
  assert.throws(() => registry.instantiate({ ownerId: 'sup', alias: 'bad-group', ownerGroupId: {}, module: spec() }), /ownerGroupId/);
  assert.throws(() => registry.instantiate({ ownerId: 'sup', alias: 'wrong-ref', module: spec(), moduleRef: { id: 'different', revision: 1, hash: 'a'.repeat(64) } }), /reference identity/);
});

test('parent calls pin owner-group relationship and may remain as historical completed ancestors', () => {
  const { record, registry } = setup();
  const parentInstance = registry.instantiate({ ownerId: 'coordinator', alias: 'parent', module: spec() });
  const parent = registry.beginCall(parentInstance.id, 'coordinator', { objective: 'parent' });
  const childInstance = registry.instantiate({ ownerId: 'child-supervisor', ownerGroupId: parentInstance.id, alias: 'child', module: spec() });
  const before = canonical(record);
  assert.throws(() => registry.beginCall(childInstance.id, 'child-supervisor', { objective: 'child', parentCallId: 'missing' }), /Unknown/);
  assert.equal(canonical(record), before);
  const child = registry.beginCall(childInstance.id, 'child-supervisor', { objective: 'child', parentCallId: parent.id });
  assert.equal(new ModuleInstances(record).validate(), true);
  const broken = structuredClone(record); broken.moduleInstances[1].ownerGroupId = 'wrong-group';
  assert.throws(() => new ModuleInstances(broken), /owner-group/);
  registry.transition(child.id, 'child-supervisor', 'cancelled');
  registry.transition(parent.id, 'coordinator', 'cancelled');
  assert.equal(new ModuleInstances(record).validate(), true);
  assert.throws(() => registry.beginCall(childInstance.id, 'child-supervisor', { objective: 'late', parentCallId: parent.id }), /terminal parent/);
});

test('instance ownership follows the immediate creator across three levels', () => {
  const { registry } = setup();
  const module = createSupervisedModuleSpec({ id: 'ownership' });
  const root = registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'root', module, moduleRef: null, bindings: {} });
  const parent = registry.instantiate({ ownerId: 'supervisor-a', ownerGroupId: root.id, alias: 'parent', module, moduleRef: null, bindings: {} });
  const child = registry.instantiate({ ownerId: 'supervisor-b', ownerGroupId: parent.id, alias: 'child', module, moduleRef: null, bindings: {} });
  assert.equal(registry.instance(child.id, 'supervisor-b').id, child.id);
  assert.throws(() => registry.instance(child.id, 'supervisor-a'), /ownership mismatch/);
  assert.throws(() => registry.instance(child.id, 'root'), /ownership mismatch/);
});

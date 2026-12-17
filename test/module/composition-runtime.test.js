import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleComposition } from '../../src/runtime/module-composition.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { compileModule } from '../../src/module/compiler.js';

const ref = id => ({ id, revision: 1, hash: 'd'.repeat(64) });
const spec = (id, inputs, outputs) => ({ ...createSupervisedModuleSpec({ id }), interface: { inputs, outputs } });
const edge = (from, output, to, input) => ({ from: { instance: from, port: output }, to: { instance: to, port: input } });
async function fixture() {
  const first = spec('first', { scope: { type: 'string', binding: 'instance', required: true }, question: { type: 'string', required: true } }, { answer: { type: 'string', required: true } });
  const second = spec('second', { source: { type: 'string', required: true } }, { report: { type: 'string', required: true } });
  const parent = spec('parent', { scope: { type: 'string', binding: 'instance', required: true }, question: { type: 'string', required: true } }, { result: { type: 'string', required: true } });
  parent.uses = { finish: { module: ref('second') }, begin: { module: ref('first') } };
  parent.wiring = [edge('$', 'scope', 'begin', 'scope'), edge('$', 'question', 'begin', 'question'), edge('begin', 'answer', 'finish', 'source'), edge('finish', 'report', '$', 'result')];
  const compiled = await compileModule(parent, { resolveModule: async selected => selected.id === 'first' ? first : second });
  const record = { moduleInstances: [], moduleCalls: [] }, registry = new ModuleInstances(record);
  const owner = registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'parent', module: parent, moduleRef: ref('parent'), bindings: { scope: 'fixed-scope' } });
  const call = registry.beginCall(owner.id, 'root', { objective: 'Compose the answer', inputs: { question: 'one' }, constraints: ['No side effects'], acceptance: ['Exact result'] });
  registry.transition(call.id, 'root', 'running');
  const member = { id: 'supervisor-parent', role: 'Supervisor', instanceId: owner.id, assignment: { callId: call.id } };
  let compileCount = 0;
  const root = { id: 'root', record, registry, library: { async compile() { compileCount++; return { compiled }; } } };
  const forbidden = [];
  const runtime = Object.fromEntries(['instantiate', 'call', 'enqueue', 'signedDelivery', 'kick'].map(name => [name, () => { forbidden.push(name); throw new Error('Helper must not execute runtime operations'); }]));
  const helper = new ModuleComposition(runtime);
  await helper.initialize(root, member, call.id);
  const child = (alias, module, bindings = {}) => registry.instantiate({ ownerId: member.id, ownerGroupId: owner.id, alias, module, moduleRef: ref(module.id), bindings });
  const beginChildCall = (alias, instance, inputs) => {
    const childCall = registry.beginCall(instance.id, member.id, { objective: call.objective, inputs, parentCallId: registry.instance(owner.id).activeCallIds[0] });
    helper.registerCall(root, registry.instance(owner.id).activeCallIds[0], alias, childCall.id);
    registry.transition(childCall.id, member.id, 'running');
    return childCall;
  };
  return { root, registry, record, owner, call, member, first, second, helper, forbidden, child, beginChildCall, get compileCount() { return compileCount; } };
}

test('composition suggestions use ordinary instantiate/call path and accepted exact data', async () => {
  const h = await fixture();
  const first = await h.helper.nextStep(h.root, h.call.id);
  assert.equal(first.action, 'instantiate'); assert.equal(first.alias, 'begin');
  assert.deepEqual(first.module, ref('first'));
  assert.deepEqual(first.bindings, { scope: { kind: 'inline', value: 'fixed-scope' } });
  const child = h.child('begin', h.first, first.bindings);
  h.registry.instance(child.id).status = 'creating';
  h.helper.registerInstance(h.root, h.call.id, 'begin', child.id);
  assert.equal((await h.helper.nextStep(h.root, h.call.id)).reason, 'selected child instance is creating');
  h.registry.instance(child.id).status = 'idle';
  const next = await h.helper.nextStep(h.root, h.call.id);
  assert.equal(next.action, 'call'); assert.equal(next.instanceId, child.id);
  assert.deepEqual(next.inputs, { question: { kind: 'inline', value: 'one' } });
  const work = h.beginChildCall('begin', child, next.inputs);
  assert.equal((await h.helper.nextStep(h.root, h.call.id)).action, 'await');
  h.registry.complete(work.id, { outputs: { answer: 'first answer' } });
  assert.match((await h.helper.nextStep(h.root, h.call.id)).reason, /acceptance/);
  assert.equal(h.registry.callRecord(work.id).acceptance, 'pending', 'helper never accepts output');
  h.registry.accept(work.id, h.member.id, 'accept');
  const second = await h.helper.nextStep(h.root, h.call.id);
  assert.equal(second.action, 'instantiate'); assert.equal(second.alias, 'finish');
  const finalChild = h.child('finish', h.second);
  h.helper.registerInstance(h.root, h.call.id, 'finish', finalChild.id);
  const finalStep = await h.helper.nextStep(h.root, h.call.id);
  assert.deepEqual(finalStep.inputs, { source: { kind: 'inline', value: 'first answer' } });
  const finalCall = h.beginChildCall('finish', finalChild, finalStep.inputs);
  h.registry.complete(finalCall.id, { outputs: { report: 'final accepted output' } }); h.registry.accept(finalCall.id, h.member.id, 'accept');
  const result = await h.helper.nextStep(h.root, h.call.id);
  assert.equal(result.action, 'outputs');
  assert.deepEqual(result.outputs, { result: { kind: 'inline', value: 'final accepted output' } });
  assert.equal(result.selectedCalls.finish.callId, finalCall.id);
  assert.deepEqual(h.forbidden, []);
});

test('repeated parent calls reuse owner alias instances but never a previous selected call/output', async () => {
  const h = await fixture();
  const existing = h.child('begin', h.first, { scope: 'fixed-scope' });
  const step = await h.helper.nextStep(h.root, h.call.id);
  assert.equal(step.action, 'call'); assert.equal(step.instanceId, existing.id, 'existing owned alias reused');
  const firstCall = h.beginChildCall('begin', existing, step.inputs);
  h.registry.complete(firstCall.id, { outputs: { answer: 'old output' } }); h.registry.accept(firstCall.id, h.member.id, 'accept');
  h.registry.complete(h.call.id, { outputs: { result: 'old parent' } });
  const repeated = h.registry.beginCall(h.owner.id, 'root', { objective: 'Second parent call', inputs: { question: 'two' } }); h.registry.transition(repeated.id, 'root', 'running');
  h.member.assignment.callId = repeated.id;
  await h.helper.initialize(h.root, h.member, repeated.id);
  const next = await h.helper.nextStep(h.root, repeated.id);
  assert.equal(next.action, 'call'); assert.equal(next.instanceId, existing.id);
  assert.equal(next.inputs.question.value, 'two');
  assert.deepEqual(h.registry.callRecord(repeated.id).composition.calls, {}, 'old accepted child call not selected implicitly');
  assert.throws(() => h.helper.registerCall(h.root, repeated.id, 'begin', firstCall.id), /parent mismatch/);
  const secondCall = h.beginChildCall('begin', existing, next.inputs);
  assert.notEqual(secondCall.id, firstCall.id);
  assert.equal(h.registry.callRecord(h.call.id).composition.calls.begin, firstCall.id);
  assert.equal(h.registry.callRecord(repeated.id).composition.calls.begin, secondCall.id);
});

test('call and instance mappings are immutable, exact, owner-scoped and contract-checked', async () => {
  const h = await fixture();
  const selected = h.child('begin', h.first, { scope: 'fixed-scope' });
  h.helper.registerInstance(h.root, h.call.id, 'begin', selected.id);
  assert.deepEqual(h.helper.registerInstance(h.root, h.call.id, 'begin', selected.id), { alias: 'begin', instanceId: selected.id });
  const other = h.registry.instantiate({ ownerId: 'other-owner', ownerGroupId: h.owner.id, alias: 'begin', module: h.first, moduleRef: ref('first'), bindings: { scope: 'fixed-scope' } });
  assert.throws(() => h.helper.registerInstance(h.root, h.call.id, 'begin', other.id), /immutable/);
  const call = h.registry.beginCall(selected.id, h.member.id, { objective: 'Wrong input', inputs: { question: 'wrong' }, parentCallId: h.call.id });
  assert.throws(() => h.helper.registerCall(h.root, h.call.id, 'begin', call.id), /inputs differ/);
  h.registry.transition(call.id, h.member.id, 'cancelled');
  const correct = h.beginChildCall('begin', selected, { question: 'one' });
  assert.deepEqual(h.helper.registerCall(h.root, h.call.id, 'begin', correct.id), { alias: 'begin', instanceId: selected.id, callId: correct.id });
  assert.throws(() => h.helper.registerCall(h.root, h.call.id, 'begin', call.id), /immutable/);
  assert.throws(() => h.helper.registerInstance(h.root, h.call.id, 'unknown', selected.id), /Unknown/);
});

test('wrong native refs, bindings, groups and owner aliases cannot be silently reused', async () => {
  for (const mismatch of ['reference', 'bindings', 'group', 'owner']) {
    const h = await fixture();
    const child = h.registry.instantiate({ ownerId: mismatch === 'owner' ? 'other' : h.member.id, ownerGroupId: mismatch === 'group' ? 'wrong-group' : h.owner.id, alias: 'begin', module: h.first, moduleRef: mismatch === 'reference' ? { ...ref('first'), hash: 'e'.repeat(64) } : ref('first'), bindings: { scope: mismatch === 'bindings' ? 'wrong-scope' : 'fixed-scope' } });
    assert.throws(() => h.helper.registerInstance(h.root, h.call.id, 'begin', child.id), /mismatch|differ/);
  }
});

test('rejected and failed selected calls await explicit correction without auto-replacement or acceptance', async () => {
  for (const outcome of ['rejected', 'failed']) {
    const h = await fixture(), child = h.child('begin', h.first, { scope: 'fixed-scope' });
    h.helper.registerInstance(h.root, h.call.id, 'begin', child.id);
    const selected = h.beginChildCall('begin', child, { question: 'one' });
    if (outcome === 'rejected') { h.registry.complete(selected.id, { outputs: { answer: 'rejected' } }); h.registry.accept(selected.id, h.member.id, 'reject', 'Not adequate'); }
    else h.registry.transition(selected.id, h.member.id, 'failed');
    const next = await h.helper.nextStep(h.root, h.call.id);
    assert.equal(next.action, 'await'); assert.equal(next.callId, selected.id); assert.match(next.reason, /explicit correction/);
    assert.equal(h.registry.callRecord(h.call.id).composition.calls.begin, selected.id);
  }
});

test('initialization requires active assigned Supervisor and is idempotent with detached return values', async () => {
  const h = await fixture();
  assert.equal(h.compileCount, 1);
  const copy = await h.helper.initialize(h.root, h.member, h.call.id); copy.instances.begin = 'tamper';
  assert.deepEqual(h.registry.callRecord(h.call.id).composition.instances, {});
  assert.equal(h.compileCount, 1);
  await assert.rejects(h.helper.initialize(h.root, { ...h.member, role: 'Agent' }, h.call.id), /assigned parent Supervisor/);
  await assert.rejects(h.helper.initialize(h.root, { ...h.member, id: 'other-supervisor' }, h.call.id), /owner is immutable/);
  h.registry.complete(h.call.id, { outputs: { result: 'done' } });
  await assert.rejects(h.helper.nextStep(h.root, h.call.id), /not active/);
});

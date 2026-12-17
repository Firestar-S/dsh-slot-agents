import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { compileModule } from '../../src/module/compiler.js';
import { createCompositionPlan, resolveReadyInputs, resolveCompositionOutputs } from '../../src/module/wiring.js';

const ref = id => ({ id, revision: 1, hash: 'a'.repeat(64) });
const edge = (from, output, to, input) => ({ from: { instance: from, port: output }, to: { instance: to, port: input } });
const spec = (id, inputs = {}, outputs = {}) => ({ ...createSupervisedModuleSpec({ id }), interface: { inputs, outputs } });
async function fixture() {
  const producer = spec('producer', { seed: { type: 'string', required: true, binding: 'instance' }, question: { type: 'string', required: true } }, { answer: { type: 'string', required: true } });
  const consumer = spec('consumer', { source: { type: 'string', required: true }, mode: { type: 'string', default: 'careful' } }, { report: { type: 'string', required: true } });
  const parent = spec('parent', { seed: { type: 'string', required: true, binding: 'instance' }, question: { type: 'string', required: true } }, { result: { type: 'string', required: true } });
  // Consumer authored first: dependency order, not insertion, must govern readiness.
  parent.uses = { consume: { module: ref('consumer') }, produce: { module: ref('producer') } };
  parent.wiring = [edge('$', 'seed', 'produce', 'seed'), edge('$', 'question', 'produce', 'question'), edge('produce', 'answer', 'consume', 'source'), edge('consume', 'report', '$', 'result')];
  const compiled = await compileModule(parent, { resolveModule: async reference => reference.id === 'producer' ? producer : consumer });
  return { compiled, plan: createCompositionPlan(compiled), parentInputs: { seed: 'instance-scope', question: 'this-call' } };
}
const call = (id, moduleId, outputs, extra = {}) => ({ id, instanceId: `instance-${moduleId}`, moduleRef: ref(moduleId), status: 'succeeded', acceptance: 'accepted', result: { status: 'succeeded', outputs }, ...extra });

test('composition projects stable dependency order and explicit type evidence', async () => {
  const { plan, compiled } = await fixture();
  assert.deepEqual(plan.nodes, ['consume', 'produce']);
  assert.deepEqual(plan.order, ['produce', 'consume']);
  assert.deepEqual(plan.dependencies, { consume: ['produce'], produce: [] });
  assert.equal(plan.typeChecks.length, 4);
  assert.ok(plan.typeChecks.every(check => check.status === 'compatible'));
  assert.equal(compiled.compiled.modules.consume.id, 'consumer');
  assert.equal('instances' in plan, false);
  assert.equal('permissions' in plan, false);
  assert.throws(() => createCompositionPlan(spec('uncompiled')), /compiled native module/);
});

test('data cycles and self-dependencies reject independently of definition reference cycles', async () => {
  const child = spec('child', { incoming: { type: 'string' } }, { outgoing: { type: 'string' } });
  const parent = spec('parent'); parent.uses = { a: { module: ref('child') }, b: { module: ref('child') } };
  parent.wiring = [edge('a', 'outgoing', 'b', 'incoming'), edge('b', 'outgoing', 'a', 'incoming')];
  const compiled = await compileModule(parent, { resolveModule: async () => child });
  assert.throws(() => createCompositionPlan(compiled), /dependency cycle/);
  parent.wiring = [edge('a', 'outgoing', 'a', 'incoming')];
  assert.throws(() => createCompositionPlan({ ...compiled, wiring: parent.wiring }), /dependency cycle/);
});

test('ready parent inputs normalize and split lifecycle bindings without evaluating data', async () => {
  const { plan, parentInputs } = await fixture();
  const result = resolveReadyInputs(plan, 'produce', { parentInputs });
  assert.equal(result.ready, true);
  assert.deepEqual(result.bindings.instance, { seed: { kind: 'inline', value: 'instance-scope' } });
  assert.deepEqual(result.bindings.call, { question: { kind: 'inline', value: 'this-call' } });
  assert.deepEqual(result.inputs, { seed: { kind: 'inline', value: 'instance-scope' }, question: { kind: 'inline', value: 'this-call' } });
  assert.deepEqual(result.missing, []);
  assert.equal(resolveReadyInputs(plan, 'produce', { parentInputs: { seed: 'x', question: '${never.eval}' } }).inputs.question.value, '${never.eval}');
  assert.throws(() => resolveReadyInputs(plan, 'produce', { parentInputs: { ...parentInputs, unknown: 'x' } }), /unknown input/);
  assert.throws(() => resolveReadyInputs(plan, 'produce', { parentInputs: { ...parentInputs, question: 3 } }), /does not match/);
});

test('missing upstream outputs remain unready despite mutable latest or unrelated outputs', async () => {
  const { plan, parentInputs } = await fixture();
  const result = resolveReadyInputs(plan, 'consume', { parentInputs, completedCalls: { unrelated: call('wrong', 'producer', { answer: 'wrong' }), lastOutput: { answer: 'not-a-call' } } });
  assert.equal(result.ready, false);
  assert.equal(result.inputs.mode.value, 'careful');
  assert.equal('source' in result.inputs, false);
  assert.match(result.missing[0].reason, /exact upstream call/);
  const missingParent = resolveReadyInputs(plan, 'produce', { parentInputs: {} });
  assert.equal(missingParent.ready, false);
  assert.equal(missingParent.missing.length, 2);
});

test('only the explicitly selected succeeded and accepted exact call is consumable', async () => {
  const { plan, parentInputs } = await fixture();
  const good = call('selected-call-1', 'producer', { answer: 'accepted exact result' });
  const options = { parentInputs, completedCalls: { produce: good }, instanceIds: { produce: good.instanceId }, selectedCallIds: { produce: good.id } };
  const result = resolveReadyInputs(plan, 'consume', options);
  assert.equal(result.ready, true);
  assert.equal(result.inputs.source.value, 'accepted exact result');
  assert.deepEqual(result.selectedCalls.produce, { callId: good.id, instanceId: good.instanceId, moduleRef: ref('producer') });
  for (const changed of [{ status: 'running' }, { status: 'failed' }, { acceptance: 'pending' }, { acceptance: 'rejected' }, { result: { status: 'failed', outputs: { answer: 'bad' } } }, { id: '' }, { instanceId: '' }, { moduleRef: { ...ref('producer'), hash: 'b'.repeat(64) } }]) {
    assert.equal(resolveReadyInputs(plan, 'consume', { parentInputs, completedCalls: { produce: { ...good, ...changed } } }).ready, false);
  }
  assert.equal(resolveReadyInputs(plan, 'consume', { ...options, selectedCallIds: { produce: 'other-call' } }).ready, false);
  assert.equal(resolveReadyInputs(plan, 'consume', { ...options, instanceIds: { produce: 'sibling-instance' } }).ready, false);
  assert.equal(resolveReadyInputs(plan, 'consume', { parentInputs, completedCalls: { produce: [good] } }).ready, false, 'never choose from a history array');
});

test('producer outputs and concrete consumer contracts are both revalidated', async () => {
  const { plan, parentInputs } = await fixture();
  assert.throws(() => resolveReadyInputs(plan, 'consume', { parentInputs, completedCalls: { produce: call('bad', 'producer', { answer: 1 }) } }), /does not match/);
  assert.throws(() => resolveReadyInputs(plan, 'consume', { parentInputs, completedCalls: { produce: call('extra', 'producer', { answer: 'ok', unknown: 'no' }) } }), /unknown input/);
  const missing = resolveReadyInputs(plan, 'consume', { parentInputs, completedCalls: { produce: call('missing', 'producer', {}) } });
  assert.equal(missing.ready, false);
  assert.match(missing.missing[0].reason, /no output port/);
  const mutated = structuredClone(plan); mutated.children.produce.interface.outputs.extra = { type: 'string', required: true };
  assert.throws(() => resolveReadyInputs(mutated, 'consume', { parentInputs, completedCalls: { produce: call('other-missing', 'producer', { answer: 'value' }) } }), /missing required/);
});

test('parent outputs assemble exact accepted call values and never last result', async () => {
  const { plan, parentInputs } = await fixture();
  const selected = call('consumer-call-1', 'consumer', { report: 'final report' });
  const result = resolveCompositionOutputs(plan, { parentInputs, completedCalls: { consume: selected } });
  assert.equal(result.ready, true);
  assert.deepEqual(result.outputs, { result: { kind: 'inline', value: 'final report' } });
  assert.equal(result.selectedCalls.consume.callId, 'consumer-call-1');
  assert.equal('inputs' in result, false);
  assert.equal(resolveCompositionOutputs(plan, { parentInputs, completedCalls: { consume: { ...selected, acceptance: 'pending' } } }).ready, false);
});

test('unknown static type implication requires actual valid target values, not optimistic coercion', async () => {
  const parent = spec('parent', { source: { type: 'opaque' } });
  parent.uses = { nested: { module: ref('child') } }; parent.wiring = [edge('$', 'source', 'nested', 'target')];
  const child = spec('child', { target: { type: 'integer', required: true, minimum: 0 } });
  const compiled = await compileModule(parent, { resolveModule: async () => child });
  const plan = createCompositionPlan(compiled);
  assert.equal(plan.typeChecks[0].status, 'unknown');
  assert.equal(resolveReadyInputs(plan, 'nested', { parentInputs: { source: 2 } }).ready, true);
  assert.throws(() => resolveReadyInputs(plan, 'nested', { parentInputs: { source: '2' } }), /does not match/);
  assert.throws(() => resolveReadyInputs(plan, 'nested', { parentInputs: { source: -1 } }), /minimum/);
});

test('no-input children, stable siblings and optional defaults remain independent pure data', async () => {
  const parent = spec('parent'); parent.uses = { one: { module: ref('child') }, two: { module: ref('child') } };
  const compiled = await compileModule(parent, { resolveModule: async () => spec('child', { mode: { type: 'string', default: 'default' } }) });
  const plan = createCompositionPlan(compiled), before = structuredClone(plan);
  assert.deepEqual(plan.order, ['one', 'two']);
  const first = resolveReadyInputs(plan, 'one');
  assert.equal(first.ready, true); first.inputs.mode.value = 'mutated';
  assert.equal(resolveReadyInputs(plan, 'two').inputs.mode.value, 'default');
  assert.deepEqual(plan, before);
  assert.throws(() => resolveReadyInputs(plan, 'missing'), /Unknown composition alias/);
});

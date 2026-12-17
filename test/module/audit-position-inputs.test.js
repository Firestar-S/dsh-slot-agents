import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { compileModule } from '../../src/module/compiler.js';
import { projectPositionInputs } from '../../src/module/execution-plan.js';

const fixture = (inputs = {}, consumes = [], positionInputs = {}) => {
  const spec = createSupervisedModuleSpec({ id: 'position-input-audit' });
  spec.interface.inputs = inputs;
  spec.positions.worker.consumes = consumes;
  spec.positions.worker.inputs = positionInputs;
  return spec;
};

test('audit: consumed inputs must satisfy both module and position contracts', async () => {
  const spec = fixture({ value: { type: 'opaque' } }, ['value'], { value: { type: 'integer', minimum: 1, required: true } });
  for (const value of ['1', 0, {}]) await assert.rejects(projectPositionInputs(spec, 'worker', { value }), /type integer|minimum/);
  assert.equal((await projectPositionInputs(spec, 'worker', { value: 2 })).inputs.value.value, 2);
  const strictModule = fixture({ value: { type: 'integer' } }, ['value'], { value: { type: 'opaque' } });
  await assert.rejects(projectPositionInputs(strictModule, 'worker', { value: 'invalid module value' }), /type integer/);
});

test('audit: required position inputs cannot read an unconsumed module value', async () => {
  const spec = fixture({ secret: { type: 'string' } }, [], { secret: { type: 'string', required: true } });
  await assert.rejects(projectPositionInputs(spec, 'worker', { secret: 'must not leak' }), /missing required input secret/);
  await assert.rejects(projectPositionInputs(fixture({}, [], { absent: { type: 'boolean', required: true } }), 'worker', {}), /missing required input absent/);
});

test('audit: consumed extras remain visible but unconsumed values stay private', async () => {
  const spec = fixture({ value: { type: 'integer' }, extra: { type: 'string' }, secret: { type: 'string' } }, ['value', 'extra'], { value: { type: 'integer' } });
  const result = await projectPositionInputs(spec, 'worker', { value: 1, extra: 'kept', secret: 'hidden' });
  assert.deepEqual(Object.keys(result.inputs).sort(), ['extra', 'value']);
  assert.equal(JSON.stringify(result).includes('hidden'), false);
});

test('audit: position defaults are local authored values and never authorize unconsumed bindings', async () => {
  const spec = fixture({ mode: { type: 'string' } }, [], { mode: { type: 'string', required: true, default: 'local' }, independent: { type: 'integer', default: 3 } });
  const result = await projectPositionInputs(spec, 'worker', { mode: 'unconsumed external value' });
  assert.equal(result.inputs.mode.value, 'local');
  assert.equal(result.inputs.independent.value, 3);
  assert.equal(JSON.stringify(result).includes('unconsumed external value'), false);
});

test('audit: absent optional position input creates no binding and consumed module defaults remain checked', async () => {
  assert.deepEqual((await projectPositionInputs(fixture({}, [], { optional: { type: 'string' } }), 'worker', {})).inputs, {});
  const spec = fixture({ value: { type: 'opaque', default: 'wrong type' } }, ['value'], { value: { type: 'boolean' } });
  await assert.rejects(projectPositionInputs(spec, 'worker', {}), /type boolean/);
});


test('audit: Reviewer projection ignores position defaults and required inputs for independent review', async () => {
  const spec = fixture({ secret: { type: 'string' } });
  spec.positions.reviewer.consumes = ['secret'];
  spec.positions.reviewer.inputs = { secret: { type: 'string', required: true }, injection: { type: 'string', default: 'must not inject' } };
  assert.deepEqual(await projectPositionInputs(spec, 'reviewer', {}), { inputs: {}, context: [], skills: [], handles: {} });
  assert.deepEqual(await projectPositionInputs(spec, 'reviewer', { secret: 'hidden' }), { inputs: {}, context: [], skills: [], handles: {} });
});

test('audit: authored reference defaults use the position port resolver and verify exact identity', async () => {
  const ref = { id: 'notes', revision: 1, hash: 'a'.repeat(64) };
  const spec = fixture({}, [], { notes: { type: 'document', default: ref } });
  const seen = [];
  const result = await projectPositionInputs(spec, 'worker', {}, { resolve: async (type, reference) => { seen.push([type, reference]); return { ...ref, body: { text: 'local reference' } }; } });
  assert.deepEqual(seen, [['document', ref]]);
  assert.equal(result.context[0].value, 'local reference');
  await assert.rejects(projectPositionInputs(spec, 'worker', {}, { resolve: async () => ({ ...ref, hash: 'b'.repeat(64), body: { text: '' } }) }), /identity mismatch/);
});

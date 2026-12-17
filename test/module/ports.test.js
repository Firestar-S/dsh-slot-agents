import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizePort, normalizePorts, validatePortValue, normalizeBinding, normalizeBindings, matchPortTypes } from '../../src/module/ports.js';
const ref = { id: 'record', revision: 2, hash: 'b'.repeat(64) };

test('ports normalize scalar aliases, namespaced types and lifecycle defaults', () => {
  assert.deepEqual(normalizePort({ type: 'text' }), { type: 'string', description: '', required: false, binding: 'call' });
  assert.equal(normalizePort({ type: 'domain:report' }).type, 'domain:report');
  for (const type of ['integer', 'number', 'boolean', 'object', 'array', 'document', 'skill', 'artifact', 'agent', 'module', 'opaque']) assert.equal(normalizePort({ type }).type, type);
  assert.equal(normalizePort({ type: 'enum', enum: ['yes', 'no'] }).type, 'enum');
  for (const port of [{ type: 'custom' }, { type: 'enum' }, { type: 'text', binding: 'resource' }, { type: 'text', required: 1 }, { type: 'number', minimum: 2, maximum: 1 }, { type: 'boolean', minimum: 1 }, { type: 'object', schema: 'code' }, { type: 'number', enum: [1, 'bad'] }, { type: 'enum', enum: ['x', 'x'] }]) assert.throws(() => normalizePort(port));
  assert.throws(() => normalizePorts(JSON.parse('{"__proto__":{"type":"text"}}')), /invalid/);
});

test('inline scalar defaults and value constraints are strict and never coercive', () => {
  const port = normalizePort({ type: 'integer', minimum: 0, maximum: 3, default: 2 });
  assert.equal(validatePortValue(port, 2), 2);
  for (const value of ['2', true, 1.5, -1, 4, null]) assert.throws(() => validatePortValue(port, value));
  assert.throws(() => normalizePort({ type: 'boolean', default: 'false' }));
  assert.throws(() => normalizePort({ type: 'enum', enum: ['a', 'b'], default: 'c' }));
  assert.equal(validatePortValue({ type: 'boolean' }, false), false);
  assert.throws(() => validatePortValue({ type: 'object' }, []));
  assert.throws(() => validatePortValue({ type: 'array' }, {}));
  assert.throws(() => validatePortValue({ type: 'number' }, Infinity));
  // Schemas are a bounded supported subset, never remote loading or expressions.
  assert.throws(() => normalizePort({ type: 'object', schema: { $ref: 'file:///never-loaded' } }), /unknown field/);
  assert.throws(() => normalizePort({ type: 'object', schema: { expression: '${no.eval}' } }), /unknown field/);
  const nested = normalizePort({ type: 'object', schema: { type: 'object', required: ['items'], additionalProperties: false, properties: { items: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'integer', minimum: 1, maximum: 3, enum: [1, 2] } } } } });
  assert.deepEqual(validatePortValue(nested, { items: [1, 2] }), { items: [1, 2] });
  for (const value of [{}, { items: [] }, { items: [1, 2, 1] }, { items: ['1'] }, { items: [3] }, { items: [0] }, { items: [4] }, { items: [1], unknown: 1 }]) assert.throws(() => validatePortValue(nested, value), /schema/);
  let deep = { type: 'array' }; for (let i = 0; i < 34; i++) deep = { type: 'array', items: deep };
  assert.throws(() => normalizePort({ type: 'array', schema: deep }), /complexity/);
});

test('binding normalization distinguishes inline, exact reference, and opaque handle', () => {
  assert.deepEqual(normalizeBinding({ type: 'text' }, 'hello'), { kind: 'inline', value: 'hello' });
  assert.deepEqual(normalizeBinding({ type: 'document' }, ref), { kind: 'reference', ref });
  assert.deepEqual(normalizeBinding({ type: 'module' }, { kind: 'reference', ref }), { kind: 'reference', ref });
  assert.deepEqual(normalizeBinding({ type: 'document' }, { kind: 'inline', value: { id: 'business-value' } }), { kind: 'inline', value: { id: 'business-value' } });
  assert.deepEqual(normalizeBinding({ type: 'object' }, ref), { kind: 'inline', value: ref });
  assert.deepEqual(normalizeBinding({ type: 'module' }, { kind: 'handle', handle: 'host:opaque-owner/key' }), { kind: 'handle', handle: 'host:opaque-owner/key' });
  assert.throws(() => normalizeBinding({ type: 'integer' }, { kind: 'handle', handle: 'valid-but-wrong-type' }), /handle not allowed/);
  assert.throws(() => normalizeBinding({ type: 'text' }, { kind: 'reference', ref }), /reference not allowed/);
  assert.throws(() => normalizeBinding({ type: 'document' }, { id: 'floating' }), /revision/);
  assert.throws(() => normalizeBinding({ type: 'document' }, { kind: 'reference', ref: { ...ref, hash: 'wrong' } }), /hash/);
  assert.throws(() => normalizeBinding({ type: 'opaque' }, { kind: 'handle', handle: '' }), /nonempty/);
  assert.throws(() => normalizeBinding({ type: 'text' }, { kind: 'inline', value: 'x', script: 'bad' }), /unknown field/);
});

test('discovery source cards are rejected as reference bindings', () => {
  const exact = { id: 'sum-check', revision: 1, hash: 'a'.repeat(64) };
  assert.throws(() => normalizeBinding({ type: 'skill' }, { kind: 'skills', ref: exact }), /discovery source card/);
  assert.throws(() => normalizeBinding({ type: 'module' }, { kind: 'modules', ref: exact }), /discovery source card/);
  assert.throws(() => normalizeBinding({ type: 'skill' }, { kind: 'inline', value: { kind: 'skills', ref: exact } }), /wrapped discovery source card/);
  assert.deepEqual(normalizeBinding({ type: 'skill' }, exact), { kind: 'reference', ref: exact });
  assert.deepEqual(normalizeBinding({ type: 'skill' }, { kind: 'reference', ref: exact }), { kind: 'reference', ref: exact });
});

test('bindings reject unknown inputs, materialize defaults and enforce required values', () => {
  const ports = { message: { type: 'text', required: true }, count: { type: 'integer', default: 3 }, flag: { type: 'boolean', default: false } };
  assert.deepEqual(normalizeBindings(ports, { message: 'hi' }), { message: { kind: 'inline', value: 'hi' }, count: { kind: 'inline', value: 3 }, flag: { kind: 'inline', value: false } });
  assert.throws(() => normalizeBindings(ports, {}), /missing required/);
  assert.throws(() => normalizeBindings(ports, { message: 'hi', extra: true }), /unknown input/);
  assert.throws(() => normalizeBindings(ports, { message: 1 }), /does not match/);
  assert.deepEqual(normalizeBindings(ports, {}, { partial: true }).count, { kind: 'inline', value: 3 });
});

test('instance-bound inputs are fixed at instantiation and cannot be replaced by calls', () => {
  const ports = { source: { type: 'document', binding: 'instance', required: true, default: ref }, question: { type: 'text', required: true }, rounds: { type: 'integer', default: 2 } };
  const instanceBindings = normalizeBindings(ports, {}, { binding: 'instance' });
  assert.deepEqual(instanceBindings, { source: { kind: 'reference', ref } });
  const call = normalizeBindings(ports, { question: 'what?' }, { binding: 'call', instanceBindings });
  assert.deepEqual(call.source, instanceBindings.source);
  assert.deepEqual(call.rounds, { kind: 'inline', value: 2 });
  assert.throws(() => normalizeBindings(ports, { source: ref, question: 'replace?' }, { binding: 'call', instanceBindings }), /instance-bound/);
  assert.throws(() => normalizeBindings(ports, { question: 'missing instance?' }, { binding: 'call' }), /missing required instance/);
  assert.throws(() => normalizeBindings(ports, { question: 'too early' }, { binding: 'instance' }), /call-bound/);
});

test('conservative type matching is directional and reports reasons', () => {
  const match = (from, to) => matchPortTypes(typeof from === 'string' ? { type: from } : from, typeof to === 'string' ? { type: to } : to).status;
  assert.equal(match('text', 'string'), 'compatible');
  assert.equal(match('integer', 'number'), 'compatible');
  assert.equal(match('number', 'integer'), 'incompatible');
  assert.equal(match('string', 'boolean'), 'incompatible');
  assert.equal(match('domain:record', 'domain:record'), 'compatible');
  assert.equal(match('domain:a', 'domain:b'), 'incompatible');
  assert.equal(match('opaque', 'string'), 'unknown');
  assert.equal(match({ type: 'object', schema: { type: 'object' } }, 'object'), 'unknown');
  assert.equal(match({ type: 'string', semantics: 'english' }, { type: 'string', semantics: 'spanish' }), 'unknown');
  assert.equal(match({ type: 'integer', minimum: 2, maximum: 5 }, { type: 'number', minimum: 1, maximum: 8 }), 'compatible');
  assert.equal(match('integer', { type: 'integer', minimum: 0 }), 'incompatible');
  assert.equal(match({ type: 'enum', enum: ['a'] }, { type: 'enum', enum: ['a', 'b'] }), 'compatible');
  assert.equal(match('string', { type: 'string', enum: ['a'] }), 'incompatible');
  assert.equal(match({ type: 'enum', enum: ['a', 'b'] }, 'string'), 'compatible');
  assert.ok(matchPortTypes({ type: 'text' }, { type: 'text' }).reasons.length);
});

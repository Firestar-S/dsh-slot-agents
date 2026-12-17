import test from 'node:test';
import assert from 'node:assert/strict';
import { clone, canonical } from '../../src/store/canonical.js';
import { normalizeModuleSpec } from '../../src/module/spec.js';
import { suggestWiring } from '../../src/module/suggest.js';

const team = (id, inputs = {}, outputs = {}) => ({
  format: 'slot-agents/module', version: 1, id, positions: {
    supervisor: { role: 'Supervisor', consumes: Object.keys(inputs), produces: Object.keys(outputs) },
    reviewer: { role: 'Reviewer' }, provisioner: { role: 'Provisioner' }, worker: { role: 'Agent' },
  }, interface: { inputs, outputs }, entry: 'supervisor',
});
const ref = (id, hash) => ({ id, revision: 1, hash });

test('unique compatible producers become suggestions, never silent wiring', () => {
  const child = team('child', { topic: { type: 'string', required: true } });
  const parent = { ...team('parent', { topic: { type: 'string', required: true } }), uses: { child: { module: ref('child', 'a'.repeat(64)) } }, wiring: [] };
  const result = suggestWiring({ module: normalizeModuleSpec(parent), children: { child: normalizeModuleSpec(child) } });
  assert.equal(result.suggestions.length, 1);
  assert.deepEqual(result.suggestions[0].from, { instance: '$', port: 'topic' });
  assert.deepEqual(result.suggestions[0].to, { instance: 'child', port: 'topic' });
  assert.equal(result.suggestions[0].status, 'compatible');
  assert.match(result.suggestions[0].note, /human publication/);
  assert.deepEqual(result.ambiguous, []);
  assert.equal(canonical(result.module && { id: result.module }), canonical({ id: 'parent' }), 'suggestion is detached evidence');
});

test('multiple candidates stay ambiguous and are never auto-picked', () => {
  const child = team('child', { topic: { type: 'string', required: true } });
  const sibling = team('sibling', {}, { topic: { type: 'string' } });
  const parent = { ...team('parent', { topic: { type: 'string' } }),
    uses: { child: { module: ref('child', 'a'.repeat(64)) }, sibling: { module: ref('sibling', 'b'.repeat(64)) } }, wiring: [] };
  const result = suggestWiring({ module: normalizeModuleSpec(parent), children: { child: normalizeModuleSpec(child), sibling: normalizeModuleSpec(sibling) } });
  assert.equal(result.suggestions.length, 0);
  assert.equal(result.ambiguous.length, 1);
  assert.deepEqual(result.ambiguous[0].to, { instance: 'child', port: 'topic' });
  assert.equal(result.ambiguous[0].candidates.length, 2);
});

test('missing producers are reported, and wired/bound/defaulted ports are skipped', () => {
  const child = team('child', { topic: { type: 'string', required: true }, fixed: { type: 'string' }, optional: { type: 'integer', default: 1 } });
  const parent = { ...team('parent', {}), uses: { child: { module: ref('child', 'a'.repeat(64)), bindings: { fixed: { kind: 'inline', value: 'done' } } } }, wiring: [] };
  let result = suggestWiring({ module: normalizeModuleSpec(parent), children: { child: normalizeModuleSpec(child) } });
  assert.deepEqual(result.suggestions, []);
  assert.deepEqual(result.ambiguous, []);
  assert.equal(result.uncovered.length, 1, 'only the required, unbound, unwired port is uncovered');
  assert.deepEqual(result.uncovered[0].to, { instance: 'child', port: 'topic' });

  const wired = { ...parent, interface: { inputs: { topic: { type: 'string' } }, outputs: {} },
    wiring: [{ from: { instance: '$', port: 'topic' }, to: { instance: 'child', port: 'topic' } }] };
  result = suggestWiring({ module: normalizeModuleSpec(wired), children: { child: normalizeModuleSpec(child) } });
  assert.deepEqual(result.uncovered, []);
  assert.deepEqual(result.suggestions, []);
  assert.equal(canonical(clone(wired)), canonical(wired), 'definitions are not mutated');
});

test('unknown child aliases and identity mismatches are rejected', () => {
  const child = team('child', { topic: { type: 'string' } });
  const parent = { ...team('parent'), uses: { child: { module: ref('other', 'a'.repeat(64)) } }, wiring: [] };
  assert.throws(() => suggestWiring({ module: normalizeModuleSpec(parent), children: { child: normalizeModuleSpec(child) } }), /identity mismatch/);
  assert.throws(() => suggestWiring({ module: normalizeModuleSpec(parent), children: {} }), /Missing resolved child/);
});

test('suggestion reasons are real contract reasons, not the status token', () => {
  const child = team('child', { topic: { type: 'string', required: true } });
  const parent = { ...team('parent', { topic: { type: 'string' } }), uses: { child: { module: ref('child', 'a'.repeat(64)) } }, wiring: [] };
  const result = suggestWiring({ module: normalizeModuleSpec(parent), children: { child: normalizeModuleSpec(child) } });
  assert.equal(result.suggestions[0].status, 'compatible');
  assert.match(result.suggestions[0].reason, /declared type and constraints are compatible/);
});

test('instance-bound targets only accept instance-bound parent sources', () => {
  const child = team('child', { plugin: { type: 'string', required: true, binding: 'instance' } });
  const uses = { child: { module: ref('child', 'a'.repeat(64)) } };
  const callBound = { ...team('parent', { plugin: { type: 'string' } }), uses, wiring: [] };
  let result = suggestWiring({ module: normalizeModuleSpec(callBound), children: { child: normalizeModuleSpec(child) } });
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.uncovered.length, 1, 'a call-bound source cannot wire an instance-bound target');

  const instanceBound = { ...team('parent', { plugin: { type: 'string', binding: 'instance' } }), uses, wiring: [] };
  result = suggestWiring({ module: normalizeModuleSpec(instanceBound), children: { child: normalizeModuleSpec(child) } });
  assert.equal(result.suggestions.length, 1);
  assert.deepEqual(result.suggestions[0].from, { instance: '$', port: 'plugin' });
});

test('a single unproven producer stays ambiguous instead of becoming a suggestion', () => {
  const child = team('child', { topic: { type: 'string', required: true } });
  const parent = { ...team('parent', { topic: { type: 'opaque' } }), uses: { child: { module: ref('child', 'a'.repeat(64)) } }, wiring: [] };
  const result = suggestWiring({ module: normalizeModuleSpec(parent), children: { child: normalizeModuleSpec(child) } });
  assert.deepEqual(result.suggestions, []);
  assert.equal(result.ambiguous.length, 1);
  assert.equal(result.ambiguous[0].candidates[0].status, 'unknown');
});

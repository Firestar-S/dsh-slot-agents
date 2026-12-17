import test from 'node:test';
import assert from 'node:assert/strict';
import { moduleLimits, normalizeModuleSpec, parseModuleSpec, createSupervisedModuleSpec, DEFAULT_LIMITS, normalizeExactRef } from '../../src/module/spec.js';

const moduleSpec = () => ({ format: 'slot-agents/module', version: 1, id: 'team', positions: { boss: { role: 'Supervisor' }, review: { role: 'Reviewer' }, hire: { role: 'Provisioner' }, one: { role: 'Agent' }, two: { role: 'Agent' } }, entry: 'boss' });
const ref = (id, extra = {}) => ({ id, revision: 1, hash: 'a'.repeat(64), ...extra });

test('ModuleSpec normalizes interface, positions, independent Agent positions and limits', () => {
  const value = normalizeModuleSpec({
    ...moduleSpec(),
    interface: { inputs: { task: { type: 'text', required: true } }, outputs: { answer: { type: 'example:answer' } } },
    positions: { ...moduleSpec().positions, one: { role: 'Agent', tools: { allow: ['read'] }, skills: [ref('skill')], documents: [ref('doc')] } },
    limits: { maxReviewRounds: 5, maxSubordinates: 4, maxAgents: 12, maxAgentDepth: 2, stallTimeoutMs: 60000, maxContextEvents: 500, delegateSupervisor: true },
  });
  assert.equal(value.interface.inputs.task.type, 'string');
  assert.deepEqual(value.positions.one.skills, [ref('skill')]);
  assert.equal(moduleLimits(value).maxReviewRounds, 5);
  assert.equal(moduleLimits(value).delegateSupervisor, true);
  assert.deepEqual(normalizeModuleSpec(value), value);
});

test('positions accept an optional bounded displayName and omit it when absent', () => {
  const named = normalizeModuleSpec({
    ...moduleSpec(),
    positions: { ...moduleSpec().positions, one: { role: 'Agent', displayName: '  搬运工  ' } },
  });
  assert.equal(named.positions.one.displayName, '搬运工');
  assert.equal(Object.hasOwn(normalizeModuleSpec(moduleSpec()).positions.one, 'displayName'), false);
  for (const displayName of [42, 'x'.repeat(81), 'bad\nname', 'bad\u007fname']) {
    assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), positions: { ...moduleSpec().positions, one: { role: 'Agent', displayName } } }), /displayName/);
  }
});

test('parsers accept JSON strings or detached data, never evaluate expressions', () => {
  const source = { ...moduleSpec(), positions: { ...moduleSpec().positions, one: { role: 'Agent', context: '${process.exit()}' } } };
  assert.equal(parseModuleSpec(JSON.stringify(source)).positions.one.context, '${process.exit()}');
  assert.deepEqual(normalizeModuleSpec(source), normalizeModuleSpec(JSON.parse(JSON.stringify(source))));
  assert.throws(() => parseModuleSpec('({format:"slot-agents/module"})'));
});

test('strict data-only validation rejects unsafe values before accessors execute', () => {
  const accessor = { ...moduleSpec() };
  Object.defineProperty(accessor, 'title', { enumerable: true, get() { throw new Error('accessor executed'); } });
  assert.throws(() => normalizeModuleSpec(accessor), /accessor/);
  for (const bad of ['__proto__', 'constructor', 'prototype', '', 'has space']) {
    assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), id: bad }), /id/);
  }
  const cyclic = moduleSpec(); cyclic.positions.one.context = cyclic;
  assert.throws(() => normalizeModuleSpec(cyclic), /cycle/);
  const sparse = []; sparse[2] = 'tag';
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), tags: sparse }), /Sparse/);
});

test('strict definitions reject legacy topology, malformed role or metadata', () => {
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), roles: {} }), /unknown field/);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), positions: { ...moduleSpec().positions, one: { role: 'CustomRole' } } }), /role/);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), tags: [''] }), /tags/);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), tags: ['x', 'x'] }), /duplicates/);
});

test('exact refs reject floating revisions, extra selectors and non-hashes', () => {
  assert.throws(() => normalizeExactRef({ ...ref('skill'), revision: '1' }), /revision/);
  assert.throws(() => normalizeExactRef({ ...ref('skill'), hash: 'abc' }), /hash/);
  assert.throws(() => normalizeExactRef({ ...ref('skill'), latest: true }), /unknown field/);
});

test('positions no longer accept an AgentSpec reference', () => {
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), positions: { ...moduleSpec().positions, one: { agent: ref('worker') } } }), /unknown field agent/);
});

test('interface consumption validates by contract name without banning Reviewer declarations', () => {
  const spec = { ...moduleSpec(), interface: { inputs: { task: { type: 'text' } } }, positions: { ...moduleSpec().positions, one: { role: 'Agent', consumes: ['task'] }, review: { role: 'Reviewer', consumes: ['task'] } } };
  assert.deepEqual(normalizeModuleSpec(spec).positions.one.consumes, ['task']);
  assert.throws(() => normalizeModuleSpec({ ...spec, positions: { ...spec.positions, one: { role: 'Agent', consumes: ['missing'] } } }), /unknown/);
});

test('uses/wiring reject undeclared endpoints, duplicate producers and malformed shapes', () => {
  const base = { ...moduleSpec(), interface: { outputs: { result: { type: 'text' } } }, uses: { child: { module: ref('child') } } };
  assert.deepEqual(normalizeModuleSpec(base).uses.child.module, ref('child'));
  assert.throws(() => normalizeModuleSpec({ ...base, uses: { child: { module: ref('child'), bindings: {} }, extra: { module: ref('extra') } }, wiring: [{ from: { instance: '$', port: 'result' }, to: { instance: 'missing', port: 'x' } }] }), /wiring/);
  assert.throws(() => normalizeModuleSpec({ ...base, wiring: [{ from: { instance: '$', port: 'result' }, to: { instance: 'child', port: 'x' } }, { from: { instance: '$', port: 'result' }, to: { instance: 'child', port: 'x' } }] }), /wiring|duplicate/);
});

test('removed parallel limits are rejected instead of silently retained', () => {
  const base = { format: 'slot-agents/module', version: 1, id: 'parallel', positions: { supervisor: { role: 'Supervisor' }, reviewer: { role: 'Reviewer' }, provisioner: { role: 'Provisioner' }, worker: { role: 'Agent' } }, entry: 'supervisor' };
  assert.throws(() => normalizeModuleSpec({ ...base, limits: { maxParallelCalls: 3 } }), /unknown field maxParallelCalls/);
  assert.throws(() => normalizeModuleSpec({ ...base, limits: { autoScale: true } }), /unknown field autoScale/);
  assert.equal(Object.hasOwn(DEFAULT_LIMITS, 'maxParallelCalls'), false);
  assert.equal(Object.hasOwn(DEFAULT_LIMITS, 'autoScale'), false);
});

test('default factory produces native supervised-team, not a legacy flow', () => {
  const value = createSupervisedModuleSpec();
  assert.equal(value.format, 'slot-agents/module');
  assert.equal(value.entry, 'supervisor');
  assert.deepEqual(Object.keys(value.positions).sort(), ['provisioner', 'reviewer', 'supervisor', 'worker']);
  assert.equal('slots' in value, false);
  assert.equal('roles' in value, false);
});

test('extends retains sparse authored overrides until exact base resolution', () => {
  const module = { format: 'slot-agents/module', version: 1, id: 'derived', extends: ref('base'), limits: { maxReviewRounds: 5 } };
  assert.deepEqual(normalizeModuleSpec(module), module);
  assert.deepEqual(parseModuleSpec(JSON.stringify(module)), module);
  assert.throws(() => normalizeModuleSpec({ ...module, extends: { id: 'base' } }), /revision/);
  assert.equal('extends' in normalizeModuleSpec({ ...moduleSpec(), extends: null }), false);
});

test('maxContextEvents is bounded event retirement policy, not a token budget', () => {
  assert.equal(moduleLimits({ ...moduleSpec(), limits: { maxContextEvents: 600 } }).maxContextEvents, 600);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), limits: { maxContextEvents: 10 } }), /maxContextEvents/);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), limits: { maxContextEvents: 20000 } }), /maxContextEvents/);
});

test('maxActiveChildCalls is an authored, bounded limit with a runtime default', () => {
  assert.equal(DEFAULT_LIMITS.maxActiveChildCalls, 4);
  const value = normalizeModuleSpec({ ...moduleSpec(), limits: { maxActiveChildCalls: 2 } });
  assert.equal(moduleLimits(value).maxActiveChildCalls, 2);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), limits: { maxActiveChildCalls: 0 } }), /maxActiveChildCalls/);
  assert.throws(() => normalizeModuleSpec({ ...moduleSpec(), limits: { maxActiveChildCalls: 17 } }), /maxActiveChildCalls/);
});

test('review protocol limits and reviewer criteria are normalized and validated', () => {
  const base = moduleSpec();
  assert.equal(DEFAULT_LIMITS.maxPlanRevisions, 3);
  assert.equal(DEFAULT_LIMITS.reviewMode, 'gated');
  assert.equal(DEFAULT_LIMITS.reviewPolicy, 'standard');
  const tuned = normalizeModuleSpec({ ...base, limits: { maxPlanRevisions: 5, reviewMode: 'verify-only', reviewPolicy: 'strict' } });
  assert.equal(moduleLimits(tuned).maxPlanRevisions, 5);
  assert.equal(moduleLimits(tuned).reviewMode, 'verify-only');
  assert.equal(moduleLimits(tuned).reviewPolicy, 'strict');
  assert.throws(() => normalizeModuleSpec({ ...base, limits: { maxPlanRevisions: 11 } }), /maxPlanRevisions/);
  assert.throws(() => normalizeModuleSpec({ ...base, limits: { reviewMode: 'sometimes' } }), /reviewMode/);
  assert.throws(() => normalizeModuleSpec({ ...base, limits: { reviewPolicy: 'yolo' } }), /reviewPolicy/);
  const reviewer = { ...base, positions: { ...base.positions, review: { role: 'Reviewer', reviewCriteria: 'Only approve writes with a rollback path.' } } };
  assert.equal(normalizeModuleSpec(reviewer).positions.review.reviewCriteria, 'Only approve writes with a rollback path.');
  assert.throws(() => normalizeModuleSpec({ ...base, positions: { ...base.positions, boss: { role: 'Supervisor', reviewCriteria: 'x' } } }), /only valid on a Reviewer/);
  assert.throws(() => normalizeModuleSpec({ ...base, positions: { ...base.positions, review: { role: 'Reviewer', reviewCriteria: 'x'.repeat(8193) } } }), /8192/);
});

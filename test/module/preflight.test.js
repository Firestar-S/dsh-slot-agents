import test from 'node:test';
import assert from 'node:assert/strict';
import { compileModule } from '../../src/module/compiler.js';
import { preflightModule } from '../../src/module/preflight.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { readAssetDependencies } from '../../src/dashboard/asset-dependencies.js';

const ref = id => ({ id, revision: 1, hash: 'a'.repeat(64) });
const spec = (id, extra = {}) => ({ format: 'slot-agents/module', version: 1, id, entry: 'worker', positions: { worker: { role: 'Agent' } }, ...extra });
const parent = id => spec(id, { limits: { maxAgents: 1 }, uses: { next: { module: ref('child') } } });

test('preflight returns root plan, visits every alias without summing seats or requiring delegation', async () => {
  const root = parent('root');
  root.uses.other = { module: ref('child') };
  const compiled = await compileModule(root, { resolveModule: () => spec('child') });
  const visited = [];
  const plan = preflightModule(compiled, undefined, (module, prefix, execution, composition) => {
    assert.equal(module.id, execution.module.id);
    visited.push([prefix, composition.order]);
  });
  assert.equal(plan.module.id, 'root');
  assert.deepEqual(visited, [['', ['next', 'other']], ['uses.next.', []], ['uses.other.', []]]);
});

test('preflight checks both seat limits and unknown native tools deep in the tree', async () => {
  const child = spec('child', { uses: { inner: { module: ref('leaf') } } });
  const leaf = spec('leaf');
  const compile = () => compileModule(parent('root'), { resolveModule: ({ id }) => id === 'child' ? child : leaf });
  leaf.positions.extra = { role: 'Agent' };
  for (const limit of ['maxSubordinates', 'maxAgents']) {
    leaf.limits = { [limit]: 1 };
    const compiled = await compile();
    assert.throws(() => preflightModule(compiled), new RegExp(`uses.next.uses.inner: .*limits.${limit}`));
  }
  leaf.limits = {};
  leaf.positions.worker.tools = { allow: ['missing'] };
  const compiled = await compile();
  assert.throws(() => preflightModule(compiled), /uses.next.uses.inner: Unknown tool implementation missing/);
  assert.doesNotThrow(() => preflightModule(compiled, new Set(['missing'])));
});

test('preflight allows Coordinator only in root; nested data cycles retain partial diagnostics', async () => {
  const child = createSupervisedModuleSpec({ id: 'child' });
  child.positions.coordinator = { role: 'Coordinator' };
  child.entry = 'coordinator';
  assert.doesNotThrow(preflightModule.bind(null, await compileModule(child)));
  const nested = await compileModule(parent('root'), { resolveModule: () => child });
  assert.throws(() => preflightModule(nested), /uses.next: .*Coordinator/);
  const cyclic = spec('child', { uses: { a: { module: ref('leaf') } },
    wiring: [{ from: { instance: 'a', port: 'out' }, to: { instance: 'a', port: 'in' } }] });
  const leaf = spec('leaf', { interface: { inputs: { in: { type: 'string' } }, outputs: { out: { type: 'string' } } } });
  const tree = await compileModule(parent('root'), { resolveModule: ({ id }) => id === 'child' ? cyclic : leaf });
  const visits = [];
  assert.throws(() => preflightModule(tree, undefined, (_, prefix, plan, dag) => visits.push([prefix, !!plan, !!dag])), /uses.next: .*dependency cycle/);
  assert.deepEqual(visits, [['', true, true], ['uses.next.', true, false]]);
});

const target = { kind: 'modules', ref: ref('root') };
function catalog(modules, calls) {
  return { compile: () => assert.fail('must not compile'), resolve(kind, exact) {
    calls.push([kind, exact.id]);
    assert.deepEqual(exact, ref(exact.id));
    return { body: modules[exact.id] ?? { format: `slot-agents/${kind.slice(0, -1)}`, version: 1, id: exact.id, text: 'private-data' } };
  } };
}

test('read-only dependency graph follows typed defaults and bindings, including inherited and shared inputs', async () => {
  const calls = [];
  const root = spec('root', { interface: { inputs: { input: { type: 'document', default: ref('doc') } },
    outputs: { output: { type: 'module', default: { kind: 'reference', ref: ref('child') } } } },
    uses: { first: { module: ref('child'), bindings: { data: ref('private-data'), skill: ref('one') } },
      second: { module: ref('child'), bindings: { skill: { kind: 'reference', ref: ref('two') } } } } });
  root.positions.worker.inputs = { local: { type: 'document', default: { kind: 'inline', value: ref('private-data') } } };
  root.positions.worker.outputs = { report: { type: 'document', default: ref('report') } };
  const child = spec('child', { extends: ref('base'), interface: { inputs: { data: { type: 'object' } } } });
  const base = spec('base', { interface: { inputs: { skill: { type: 'skill', binding: 'instance' }, data: { type: 'document' } } } });
  const result = await readAssetDependencies(catalog({ root, child, base }, calls), target);
  assert.equal(result.coverage.complete, true);
  assert.deepEqual(calls, [['modules', 'root'], ['documents', 'doc'], ['modules', 'child'], ['modules', 'base'], ['skills', 'one'], ['skills', 'two'], ['documents', 'report']]);
  assert.equal(result.edges.filter(edge => edge.relation === 'binding').length, 2);
  assert.equal(result.edges.filter(edge => edge.relation === 'default').length, 3);
  assert.doesNotMatch(JSON.stringify(result), /private-data/);
});

test('untyped, malformed and unsupported references do not trigger guesses or claim complete coverage', async () => {
  const root = parent('root'), calls = [];
  root.interface = { inputs: { artifact: { type: 'artifact', default: ref('private-data') } } };
  root.uses.next.bindings = { unknown: ref('private-data'), doc: { id: 'private-data' } };
  const child = spec('child', { interface: { inputs: { doc: { type: 'document' } } } });
  const result = await readAssetDependencies(catalog({ root, child }, calls), target);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.errors.map(error => error.code), ['UNKNOWN_REFERENCE_KIND', 'UNKNOWN_PORT', 'INVALID_REFERENCE']);
  assert.deepEqual(calls, [['modules', 'root'], ['modules', 'child']]);
  assert.doesNotMatch(JSON.stringify(result), /private-data/);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { compileModule, normalizeModuleSpec } from '../../src/module/compiler.js';
const hash = 'c'.repeat(64);
const ref = id => ({ id, revision: 1, hash });
const team = (id = 'parent', extra = {}) => ({ format: 'slot-agents/module', version: 1, id, positions: { supervisor: { role: 'Supervisor' }, reviewer: { role: 'Reviewer' }, provisioner: { role: 'Provisioner' }, worker: { role: 'Agent' } }, entry: 'supervisor', ...extra });
const child = extra => team('child', { interface: { inputs: { task: { type: 'string', required: true } }, outputs: { answer: { type: 'string' } } }, ...extra });
const wire = (from, fromPort, to, toPort) => ({ from: { instance: from, port: fromPort }, to: { instance: to, port: toPort } });

test('compiler returns native normalized module without old flow format dependency', async () => {
  const value = await compileModule(team());
  assert.equal(value.format, 'slot-agents/module');
  assert.deepEqual(value.compiled, { references: [], typeChecks: [], modules: {} });
  assert.equal(value.positions.provisioner.role, 'Provisioner');
  assert.equal('slots' in value, false);
  assert.equal('roles' in value, false);
  assert.throws(() => normalizeModuleSpec(value), /compiled/);
  await assert.rejects(compileModule(value), /compiled/);
});



test('uses compile recursively, wiring checks contracts and preserves native refs', async () => {
  const spec = team('parent', { interface: { inputs: { request: { type: 'text' } }, outputs: { result: { type: 'text' } } }, uses: { nested: { module: ref('child') } }, wiring: [wire('$', 'request', 'nested', 'task'), wire('nested', 'answer', '$', 'result')] });
  const value = await compileModule(spec, { resolveModule: async received => { assert.deepEqual(received, ref('child')); return child(); } });
  assert.deepEqual(value.uses.nested.module, ref('child'));
  assert.equal(value.compiled.modules.nested.id, 'child');
  assert.deepEqual(value.compiled.typeChecks.map(check => check.status), ['compatible', 'compatible']);
  assert.equal(value.compiled.references[0].kind, 'module');
  assert.deepEqual(value.uses.nested.bindings, {});
});

test('child static bindings materialize defaults and audit exact reference-valued inputs', async () => {
  const spec = team('parent', { uses: { nested: { module: ref('child'), bindings: { task: 'hello', attachment: ref('document') } } } });
  const value = await compileModule(spec, { resolveModule: async () => child({ interface: { inputs: { task: { type: 'text', required: true }, count: { type: 'integer', default: 2 }, attachment: { type: 'document' } } } }) });
  assert.deepEqual(value.uses.nested.bindings.task, { kind: 'inline', value: 'hello' });
  assert.deepEqual(value.uses.nested.bindings.count, { kind: 'inline', value: 2 });
  assert.ok(value.compiled.references.some(item => item.path === 'uses.nested.bindings.attachment' && item.kind === 'document' && item.ref.id === 'document'));
  await assert.rejects(compileModule(team('parent', { uses: { nested: { module: ref('child') } } }), { resolveModule: async () => child() }), /missing required child input task/);
  await assert.rejects(compileModule(team('parent', { uses: { nested: { module: ref('child'), bindings: { unknown: 1 } } } }), { resolveModule: async () => child() }), /unknown input/);
});

test('wiring rejects nonexistent child ports, incompatible types and competing authored producer', async () => {
  const base = team('parent', { interface: { inputs: { data: { type: 'boolean' } } }, uses: { nested: { module: ref('child') } }, wiring: [wire('$', 'data', 'nested', 'task')] });
  await assert.rejects(compileModule(base, { resolveModule: async () => child() }), /incompatible/);
  await assert.rejects(compileModule({ ...base, wiring: [wire('$', 'data', 'nested', 'missing')] }, { resolveModule: async () => child() }), /unknown target port/);
  await assert.rejects(compileModule({ ...base, wiring: [wire('nested', 'missing', '$', 'not-output')] }, { resolveModule: async () => child() }), /unknown parent port/);
  const withBinding = { ...base, interface: { inputs: { data: { type: 'text' } } }, uses: { nested: { module: ref('child'), bindings: { task: 'same-as-default' } } } };
  await assert.rejects(compileModule(withBinding, { resolveModule: async () => child({ interface: { inputs: { task: { type: 'text', default: 'same-as-default' } } } }) }), /also has a static binding/);
});

test('wiring supersedes only fallback defaults and enforces instance binding direction', async () => {
  const base = team('parent', { interface: { inputs: { source: { type: 'text', binding: 'instance' } } }, uses: { nested: { module: ref('child') } }, wiring: [wire('$', 'source', 'nested', 'task')] });
  const resolveModule = async () => child({ interface: { inputs: { task: { type: 'text', binding: 'instance', required: true, default: 'fallback' } } } });
  const value = await compileModule(base, { resolveModule });
  assert.equal('task' in value.uses.nested.bindings, false);
  await assert.rejects(compileModule({ ...base, interface: { inputs: { source: { type: 'text' } } } }, { resolveModule }), /instance input requires/);
});

test('unknown compatibility stays explicit, not silently compatible', async () => {
  const spec = team('parent', { interface: { inputs: { source: { type: 'opaque' } } }, uses: { nested: { module: ref('child') } }, wiring: [wire('$', 'source', 'nested', 'task')] });
  const value = await compileModule(spec, { resolveModule: async () => child() });
  assert.equal(value.compiled.typeChecks[0].status, 'unknown');
  assert.ok(value.compiled.typeChecks[0].reasons.length);
});

test('reference defaults audit exact pins, unrelated inline object identity is not a ref', async () => {
  const value = await compileModule(team('parent', { interface: { inputs: { resource: { type: 'document', default: ref('document') }, data: { type: 'object', default: { id: 'business' } } } } }));
  assert.deepEqual(value.compiled.references.map(item => item.ref.id), ['document']);
});

test('recursive use cycles reject while sibling instances of one definition remain valid', async () => {
  const self = team('child', { uses: { again: { module: ref('child') } } });
  await assert.rejects(compileModule(self, { resolveModule: async () => self }), /cyclic module use/);
  const siblings = team('parent', { uses: { one: { module: ref('child') }, two: { module: ref('child') } } });
  let resolutions = 0;
  const value = await compileModule(siblings, { resolveModule: async () => { resolutions++; return team('child'); } });
  assert.equal(resolutions, 1);
  assert.notEqual(value.compiled.modules.one, value.compiled.modules.two);
  assert.equal(Object.keys(value.compiled.modules).length, 2);
});

const derived = (id, base, overrides = {}) => ({ format: 'slot-agents/module', version: 1, id, extends: ref(base), ...overrides });
const resolveMap = entries => async reference => {
  if (!Object.hasOwn(entries, reference.id)) throw new Error(`Missing exact package ${reference.id}`);
  return { ...ref(reference.id), body: entries[reference.id] };
};

test('module extends merges maps, inherits entry and metadata but replaces entire authored positions', async () => {
  const base = team('base', { title: 'Base title', description: 'Base description', tags: ['base'], interface: { inputs: { input: { type: 'text' }, retained: { type: 'boolean' } }, outputs: { result: { type: 'text' } } }, limits: { maxReviewRounds: 4, maxAgents: 50, maxContextEvents: 900 }, tools: { baseTool: { source: 'base' }, retainedTool: {} } });
  base.positions.worker = { role: 'Agent', context: 'base-worker', tools: { allow: ['read'], deny: ['bash'] } };
  const raw = derived('child', 'base', { title: 'Child title', positions: { worker: { role: 'Agent', context: 'child-worker' }, extra: { role: 'Agent' } }, interface: { inputs: { input: { type: 'integer' } } }, limits: { maxReviewRounds: 6, maxContextEvents: 500 }, tools: { baseTool: { source: 'child' } } });
  const value = await compileModule(raw, { resolveModule: resolveMap({ base }) });
  assert.equal(value.id, 'child'); assert.equal(value.title, 'Child title'); assert.equal(value.description, 'Base description'); assert.deepEqual(value.tags, ['base']);
  assert.equal(value.entry, 'supervisor'); assert.equal(value.positions.reviewer.role, 'Reviewer'); assert.equal(value.positions.extra.role, 'Agent');
  assert.deepEqual(value.positions.worker.tools, { allow: [], deny: [] }, 'position replacement does not inherit tool grants');
  assert.equal(value.interface.inputs.input.type, 'integer'); assert.equal(value.interface.inputs.retained.type, 'boolean'); assert.equal(value.interface.outputs.result.type, 'string');
  assert.equal(value.limits.maxReviewRounds, 6); assert.equal(value.limits.maxAgents, 50); assert.equal(value.limits.maxContextEvents, 500);
  assert.equal(value.tools.baseTool.source, 'child'); assert.ok(value.tools.retainedTool);
  assert.equal('extends' in value, false);
  assert.ok(value.compiled.references.some(item => item.kind === 'module' && item.path === 'extends' && item.ref.id === 'base'));
  const { compiled, ...definition } = value; assert.deepEqual(normalizeModuleSpec(definition), definition);
});

test('base wiring concatenates, merged aliases replace, and conflicting destinations reject', async () => {
  const base = team('base', { interface: { inputs: { data: { type: 'text' } } }, uses: { nested: { module: ref('old-child') } }, wiring: [wire('$', 'data', 'nested', 'task')] });
  const childDefinition = child();
  const raw = derived('derived', 'base', { uses: { nested: { module: ref('child') } } });
  const resolveModule = resolveMap({ base, child: childDefinition });
  const value = await compileModule(raw, { resolveModule });
  assert.deepEqual(value.uses.nested.module, ref('child')); assert.equal(value.wiring.length, 1);
  await assert.rejects(compileModule({ ...raw, wiring: [wire('$', 'data', 'nested', 'task')] }, { resolveModule }), /duplicate wiring destination/);
});


test('extends rejects missing bases, exact hash mismatch, format changes and unknown DSL', async () => {
  await assert.rejects(compileModule(derived('child', 'missing'), { resolveModule: resolveMap({}) }), /extends missing@1: Missing exact package/);
  await assert.rejects(compileModule(derived('child', 'base'), { resolveModule: async () => ({ ...ref('base'), hash: 'f'.repeat(64), body: team('base') }) }), /extends base@1:.*hash does not match/);
  await assert.rejects(compileModule({ ...derived('child', 'base'), format: 'other/module' }, { resolveModule: resolveMap({ base: team('base') }) }), /format\/version/);
  await assert.rejects(compileModule({ ...derived('child', 'base'), merge: 'eval' }, { resolveModule: resolveMap({ base: team('base') }) }), /unknown field/);
  await assert.rejects(compileModule(derived('child', 'base'), {}), /resolveModule is required/);
});

test('module and agent extends cycles reject, inheritance depth is at most eight links', async () => {
  const cycle = { one: derived('one', 'two'), two: derived('two', 'one') };
  await assert.rejects(compileModule(cycle.one, { resolveModule: resolveMap(cycle) }), /cyclic module extends/);
  const chain = { end: team('end') }; for (let i = 8; i >= 1; i--) chain[`b${i}`] = derived(`b${i}`, i === 8 ? 'end' : `b${i + 1}`);
  const valid = await compileModule(chain.b1, { resolveModule: resolveMap(chain) }); assert.equal(valid.id, 'b1');
  await assert.rejects(compileModule(derived('too-deep', 'b1'), { resolveModule: resolveMap(chain) }), /maximum depth 8/);
});

test('normalized AssetLibrary-style extends envelopes retain omissions and exact transitive base pins', async () => {
  const base = team('base', { title: 'Inherited title', limits: { maxAgents: 63, maxContextEvents: 700 } });
  const middle = normalizeModuleSpec(derived('middle', 'base', { description: 'Middle description', limits: { maxReviewRounds: 5 } }));
  const leaf = normalizeModuleSpec(derived('leaf', 'middle', { positions: { worker: { role: 'Agent', context: 'leaf' } } }));
  const resolveModule = resolveMap({ base: normalizeModuleSpec(base), middle });
  const value = await compileModule(leaf, { resolveModule });
  assert.equal(value.id, 'leaf'); assert.equal(value.title, 'Inherited title'); assert.equal(value.description, 'Middle description'); assert.equal(value.limits.maxAgents, 63); assert.equal(value.limits.maxReviewRounds, 5);
  assert.deepEqual(value.compiled.references.filter(item => item.path.startsWith('extends')).map(item => item.ref), [ref('middle'), ref('base')]);
  const { compiled, ...definition } = value;
  const again = await compileModule(normalizeModuleSpec(definition), { resolveModule }); assert.equal(again.positions.worker.context, 'leaf');
});

test('skill ports are capability and must be instance-bound', async () => {
  const spec = team('capability', { interface: { inputs: { knowledge: { type: 'skill' } } } });
  spec.positions.worker.consumes = ['knowledge'];
  await assert.rejects(compileModule(spec), /skill ports must be instance-bound/);
  spec.interface.inputs.knowledge.binding = 'instance';
  const compiled = await compileModule(spec);
  assert.equal(compiled.interface.inputs.knowledge.binding, 'instance');
  const local = team('local-capability');
  local.positions.worker.inputs = { checker: { type: 'skill' } };
  await assert.rejects(compileModule(local), /skill ports must be instance-bound/);
});

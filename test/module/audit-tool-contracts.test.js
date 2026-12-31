import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { createSupervisedModuleSpec, normalizeModuleSpec } from '../../src/module/spec.js';
import { MODULE_TOOL_CONTRACTS } from '../../src/module/role-contracts.js';

function fixture() {
  const glob = { name: 'glob', description: 'Find files, not directories. Includes hidden and ignored files.', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] }, execute() { throw new Error('MUST_NOT_EXECUTE'); }, output: { schema: { secret: 'OUTPUT_METADATA_NOT_FOR_REVIEW' } }, context: 'EXTERNAL_CONTEXT_NOT_FOR_REVIEW' };
  const read = { name: 'read', description: 'Read UTF-8 text.', parameters: { type: 'object', properties: {} } };
  const write = { name: 'write', description: 'UNAUTHORIZED_WRITE', parameters: { type: 'object' } };
  const packageTool = { name: 'skill0__check__abc', description: 'MUST_NOT_PROJECT_PACKAGE_AS_NATIVE', parameters: { type: 'object' } };
  const module = createSupervisedModuleSpec({ id: 'host-tool-contracts', tools: { allow: ['glob', 'read', 'write'], deny: ['write'] } });
  const root = { agent: { ctx: { tools: { schemas(agent) { assert.equal(agent, root.agent); return [glob, read, write, packageTool]; } } } }, record: { moduleCalls: [] }, ledger: { getTask: () => { throw new Error('no ledger task'); } }, registry: { callRecord: () => ({ objective: 'Validate all files', constraints: ['Read only'], acceptanceCriteria: ['No sampling'], outputContract: {} }), instance: () => ({ module: { interface: { inputs: {} } } }) } };
  const runtime = new ModuleRuntime({}, { adapter: {} });
  runtime.roleMember = () => ({ id: 'reviewer', role: 'Reviewer' });
  return { runtime, root, module, glob, read, write, packageTool };
}

test('Reviewer receives exact allowed native Host contracts without executable or foreign context', async () => {
  const { runtime, root, glob } = fixture();
  const task = { id: 'work', revision: 1, hash: 'a'.repeat(64), definition: { objective: 'Enumerate', context: { executionTools: ['glob', 'read', 'skill0__check__abc', 'not-installed'], inputs: { secret: 'PRIVATE_BINDING' }, bindings: { secret: 'PRIVATE_BINDING' } }, constraints: [], acceptance: [] } };
  let payload;
  runtime.enqueue = (_root, _reviewer, _assignment, value) => { payload = value; };
  await runtime.requestReview(root, { id: 'supervisor', instanceId: 'instance' }, task, { callId: 'call' }, {});
  const contracts = payload.inputs.executionToolContracts;
  assert.deepEqual(contracts.map(tool => tool.name), ['glob', 'read']);
  assert.match(contracts[0].description, /not directories.*hidden and ignored/);
  for (const tool of contracts) assert.deepEqual(Object.keys(tool).sort(), ['name', 'description', 'parameters'].sort());
  assert.doesNotMatch(JSON.stringify(payload.inputs), /UNAUTHORIZED_WRITE|MUST_NOT_PROJECT_PACKAGE_AS_NATIVE|OUTPUT_METADATA_NOT_FOR_REVIEW|EXTERNAL_CONTEXT_NOT_FOR_REVIEW|PRIVATE_BINDING/);
  contracts[0].parameters.properties.pattern.type = 'number';
  assert.equal(glob.parameters.properties.pattern.type, 'string');
  assert.equal(task.definition.context.inputs.secret, 'PRIVATE_BINDING');
});

test('Reviewer receives a seat-owned package contract instead of treating it as native overreach', async () => {
  const { runtime, root, packageTool } = fixture();
  runtime.members.set('worker', { id: 'worker', role: 'Agent', instanceId: 'instance', packageTools: [packageTool] });
  const task = { id: 'work', revision: 1, hash: 'a'.repeat(64), definition: { objective: 'Check', context: { executionTools: ['glob', 'skill0__check__abc'] }, constraints: [], acceptance: [] } };
  let payload;
  runtime.enqueue = (_root, _reviewer, _assignment, value) => { payload = value; };
  await runtime.requestReview(root, { id: 'supervisor', instanceId: 'instance' }, task, { callId: 'call', workerId: 'worker' }, {});
  const contracts = payload.inputs.executionToolContracts;
  const pkg = contracts.find(tool => tool.name === 'skill0__check__abc');
  assert.equal(pkg?.kind, 'package');
  assert.deepEqual(contracts.filter(tool => tool.kind !== 'package').map(tool => tool.name), ['glob']);
});

test('child review projects entry tools, honors readOnly and distinguishes supervised delegation', async () => {
  const { runtime, root, module, packageTool } = fixture();
  const child = { id: 'child', instanceId: 'target', readOnly: false };
  const target = { id: 'target', module: { ...module, entry: 'leaf', positions: { ...module.positions,
    leaf: { role: 'Agent', tools: { allow: ['glob', 'read', 'write'], deny: ['glob'] } } } } };
  root.registry.callRecord = id => id === child.id ? child : { id: 'parent' };
  root.registry.instance = () => target;
  runtime.instanceSessions = () => [{ instanceId: target.id, position: 'leaf', role: 'Agent', packageTools: [packageTool] }];
  const task = { id: 'proposal', definition: { context: { inputs: {} } } };
  let inputs;
  runtime.enqueue = (_root, _reviewer, _assignment, value) => { inputs = value.inputs; };
  const review = () => runtime.requestReview(root, { id: 'owner' }, task,
    { operation: 'call', callId: 'parent', targetCallId: child.id }, {});
  await review();
  assert.deepEqual(inputs.definition.context.executionTools, ['read', 'write', packageTool.name]);
  assert.deepEqual(inputs.executionToolContracts.map(t => t.name), ['read', 'write', packageTool.name]);
  assert.equal(inputs.executionToolContracts.at(-1).kind, 'package');
  assert.equal(task.definition.context.executionTools, undefined);
  child.readOnly = true;
  await review();
  assert.deepEqual(inputs.definition.context.executionTools, ['read']);
  assert.deepEqual(inputs.executionToolContracts.map(t => t.name), ['read']);
  target.module.entry = 'supervisor';
  await review();
  assert.equal(inputs.childCallScope.role, 'Supervisor');
  assert.match(inputs.childCallScope.note, /delegates/);
  assert.equal(inputs.definition.context.executionTools, undefined);
});

test('Supervisor sees Host glob semantics only on Agent positions and only for allowed native tools', async () => {
  const { runtime, root, module, glob } = fixture();
  const projected = await runtime.projectInputs(root, module, 'supervisor', {});
  const worker = projected.positions.find(position => position.role === 'Agent');
  assert.deepEqual(worker.nativeToolContracts.map(tool => tool.name), ['glob', 'read']);
  assert.match(worker.nativeToolContracts[0].description, /hidden and ignored files/);
  assert.doesNotMatch(JSON.stringify(worker.nativeToolContracts), /UNAUTHORIZED_WRITE|MUST_NOT_PROJECT_PACKAGE_AS_NATIVE|OUTPUT_METADATA_NOT_FOR_REVIEW|EXTERNAL_CONTEXT_NOT_FOR_REVIEW/);
  assert.ok(projected.positions.filter(position => position.role !== 'Agent').every(position => !Object.hasOwn(position, 'nativeToolContracts')));
  worker.nativeToolContracts[0].parameters.properties.pattern.type = 'boolean';
  assert.equal(glob.parameters.properties.pattern.type, 'string');
  const reviewer = await runtime.projectInputs(root, module, 'reviewer', {});
  assert.deepEqual(reviewer, { context: [], skillInstructions: [] });
});

test('missing Host schemas never fabricate package or native tool contracts', async () => {
  const { runtime, root, module } = fixture();
  root.agent = {};
  const result = await runtime.projectInputs(root, module, 'supervisor', {});
  assert.deepEqual(result.positions.find(position => position.role === 'Agent').nativeToolContracts, []);
});

test('Supervisor sees instance-bound package tools separately from native tool allowlists', async () => {
  const { runtime, root, module, packageTool } = fixture();
  runtime.members.set('worker', { id: 'worker', role: 'Agent', instanceId: 'instance', position: 'worker', packageTools: [packageTool] });
  root.record.sessions = [{ id: 'worker', role: 'Agent', instanceId: 'instance', position: 'worker' }];
  const projected = await runtime.projectInputs(root, module, 'supervisor', {}, 'instance');
  const worker = projected.positions.find(position => position.role === 'Agent');
  assert.deepEqual(worker.packageTools, [{ name: packageTool.name, description: packageTool.description }]);
  assert.ok(!worker.nativeToolContracts.some(tool => tool.name === packageTool.name), 'package tools stay out of native contracts');
  assert.deepEqual(runtime.supervisorRoster(root, 'instance').agentSeats[0].packageTools, [packageTool.name]);
});

test('the inline ModuleSpec example in the Coordinator tool description is itself valid and carries worker output ports', () => {
  const description = MODULE_TOOL_CONTRACTS.instantiate_module.description;
  const start = description.indexOf('{"format":"slot-agents/module"');
  const end = description.indexOf('. Supervisor handoff', start);
  assert.ok(start >= 0 && end > start, 'inline example is present');
  const spec = normalizeModuleSpec(JSON.parse(description.slice(start, end)));
  assert.equal(spec.entry, 'supervisor');
  assert.deepEqual(spec.positions.worker.tools.allow, ['read', 'glob', 'grep', 'write', 'edit']);
  assert.deepEqual(spec.positions.worker.outputs.result, { type: 'object', description: '', required: true, binding: 'call' });
  assert.ok(spec.positions.worker.produces.includes('result'));
});

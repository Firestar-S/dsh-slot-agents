import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRuntime } from '../../src/runtime/module-runtime.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { createInteraction, projectInteraction } from '../../src/module/interaction.js';
import { MODULE_ROLE_PROMPTS } from '../../src/module/role-contracts.js';

function fixture() {
  const module = createSupervisedModuleSpec({ id: 'context-audit', tools: { allow: ['read'], deny: [] } });
  module.interface.inputs = {
    scope: { type: 'string', required: true, binding: 'call' },
    secret: { type: 'string', required: true, binding: 'instance' },
  };
  module.positions.supervisor.consumes = ['scope'];
  module.positions.worker.consumes = ['scope', 'secret'];
  module.positions.supervisor.context = 'SUPERVISOR_AUTHORED_CONTEXT';
  module.positions.worker.context = 'WORKER_AUTHORED_CONTEXT';
  module.positions.reviewer.context = 'REVIEWER_EXTERNAL_CONTEXT';
  const instance = { module };
  const root = { agent: {}, record: { deliveries: [] }, registry: { instance: () => instance } };
  const runtime = new ModuleRuntime({}, { adapter: {} });
  return { module, root, runtime };
}

test('authored position context enters non-Reviewer prompt without breaking Reviewer isolation', () => {
  const { root, runtime } = fixture();
  const supervisor = { id: 'supervisor', role: 'Supervisor', instanceId: 'instance', position: 'supervisor' };
  const reviewer = { id: 'reviewer', role: 'Reviewer', instanceId: 'instance', position: 'reviewer' };
  assert.match(runtime.options(root, supervisor).prompt, /SUPERVISOR_AUTHORED_CONTEXT/);
  assert.match(runtime.options(root, supervisor).prompt, /Reviewer approval gates the plan before execution, not the returned result/);
  assert.match(runtime.options(root, supervisor).prompt, /Child-team delegation for this module: DISABLED/);
  assert.doesNotMatch(runtime.options(root, reviewer).prompt, /REVIEWER_EXTERNAL_CONTEXT|WORKER_AUTHORED_CONTEXT/);
});

test('Supervisor sees planning seat metadata but not unconsumed binding values or resource bodies', async () => {
  const { module, root, runtime } = fixture();
  const inputs = { scope: 'data', secret: 'UNCONSUMED_PRIVATE_BINDING' };
  const supervisor = await runtime.projectInputs(root, module, 'supervisor', inputs);
  const worker = supervisor.positions.find(position => position.name === 'worker');
  assert.equal(worker.context, 'WORKER_AUTHORED_CONTEXT');
  assert.deepEqual(worker.tools, { allow: ['read'], deny: [] });
  assert.deepEqual(worker.consumes, ['scope', 'secret']);
  assert.ok(worker.outputs);
  assert.deepEqual(Object.keys(worker).sort(), ['name', 'role', 'context', 'tools', 'consumes', 'produces', 'outputs', 'nativeToolContracts'].sort());
  assert.doesNotMatch(JSON.stringify(supervisor), /UNCONSUMED_PRIVATE_BINDING/);
  assert.equal(Object.hasOwn(supervisor, 'secret'), false);
  const agent = await runtime.projectInputs(root, module, 'worker', inputs);
  assert.equal(Object.hasOwn(agent, 'positions'), false);
  const reviewer = await runtime.projectInputs(root, module, 'reviewer', inputs);
  assert.deepEqual(reviewer, { context: [], skillInstructions: [] });
});

test('inspect_assignment reproduces the addressed business projection rather than only dispatch metadata', async () => {
  const { root, runtime } = fixture();
  const member = { id: 'provisioner', role: 'Provisioner', instanceId: 'instance', position: 'provisioner', deliveryId: 'delivery', assignment: { purpose: 'provision', taskId: 'task', revision: 1, hash: 'a'.repeat(64) } };
  const envelope = createInteraction({ kind: 'call', sender: { id: 'supervisor', role: 'Supervisor' }, to: { id: member.id, role: member.role }, rootId: 'root', payload: { objective: 'Create the approved worker', inputs: { operation: 'hire', position: 'worker', executionTools: ['read'] } } });
  root.record.deliveries.push({ id: member.deliveryId, sessionId: member.id, envelope });
  const result = await runtime.executeTool(root, member, 'inspect_assignment', {});
  assert.equal(result.objective, 'Create the approved worker');
  assert.deepEqual(result.inputs, envelope.payload.inputs);
  assert.deepEqual(result.assignment, { purpose: 'provision', taskId: 'task' });
  assert.equal(member.assignment.taskId, 'task', 'signed dispatch remains Host-owned');
  assert.equal(Object.hasOwn(result, 'header'), false);
  assert.equal(Object.hasOwn(result, 'signatures'), false);
  result.inputs.executionTools.push('write');
  assert.deepEqual(envelope.payload.inputs.executionTools, ['read'], 'inspection is detached data, not mutable authority');
});

test('inspect_assignment cannot read a different session delivery or Reviewer external context', async () => {
  const { root, runtime } = fixture();
  const reviewer = { id: 'reviewer', role: 'Reviewer', instanceId: 'instance', position: 'reviewer', deliveryId: 'review', assignment: { purpose: 'review' } };
  const envelope = createInteraction({ kind: 'call', sender: { id: 'supervisor', role: 'Supervisor' }, to: { id: reviewer.id, role: reviewer.role }, rootId: 'root', payload: { objective: 'Review the original objective', inputs: { plan: { position: 'worker' } } } });
  root.record.deliveries.push({ id: 'review', sessionId: reviewer.id, envelope });
  const result = await runtime.executeTool(root, reviewer, 'inspect_assignment', {});
  assert.equal(Object.hasOwn(result, 'positionContext'), false);
  assert.doesNotMatch(JSON.stringify(result), /REVIEWER_EXTERNAL_CONTEXT/);
  reviewer.id = 'other';
  assert.deepEqual(await runtime.executeTool(root, reviewer, 'inspect_assignment', {}), reviewer.assignment);
});

test('initial and reused Agent work disclose the exact current position output contract', async () => {
  const { module, root, runtime } = fixture();
  module.positions.worker.outputs = {
    findings: { type: 'array', required: true, schema: { type: 'array', items: { type: 'object', required: ['path', 'verdict'], properties: { path: { type: 'string' }, verdict: { type: 'string', enum: ['pass', 'fail'] } }, additionalProperties: false } } },
  };
  const expected = structuredClone(module.positions.worker.outputs);
  const call = { id: 'call', instanceId: 'instance', assignments: [], outputContract: { unrelatedCallOutput: { type: 'string' } } };
  const worker = { id: 'worker', role: 'Agent', position: 'worker', instanceId: 'instance', packageTools: [], inputProjection: { inputs: { scope: 'data' }, context: [] } };
  const deliveries = [];
  runtime.signedDelivery = async (_root, task, member, assignment, payload) => {
    const envelope = createInteraction({ kind: 'call', sender: { id: 'supervisor', role: 'Supervisor' }, to: { id: member.id, role: member.role }, rootId: 'root', payload });
    member.assignment = { ...assignment, taskId: task.id };
    member.deliveryId = `delivery-${task.id}`;
    root.record.deliveries.push({ id: member.deliveryId, sessionId: member.id, envelope });
    deliveries.push(projectInteraction(envelope));
  };
  for (const id of ['first-work', 'next-reviewed-work']) {
    const work = { id, definition: { objective: `Execute ${id}`, context: { executionTools: ['read'] }, constraints: ['Read only'], acceptance: ['Exact typed output'] } };
    call.assignments.push({ id, operation: 'work', taskId: id, status: 'working', position: 'worker', workerId: 'worker' });
    await runtime.dispatchWork(root, call, work, worker);
    const sent = deliveries.at(-1);
    assert.deepEqual(sent.outputContract, expected);
    assert.equal(Object.hasOwn(sent.outputContract, 'unrelatedCallOutput'), false);
    const inspected = await runtime.executeTool(root, worker, 'inspect_assignment', {});
    assert.deepEqual(inspected.outputContract, expected);
    sent.outputContract.findings.schema.items.required.push('mutation');
    assert.deepEqual(module.positions.worker.outputs, expected, 'model-facing contract never mutates the authored definition');
  }
  assert.equal(deliveries.length, 2);
});


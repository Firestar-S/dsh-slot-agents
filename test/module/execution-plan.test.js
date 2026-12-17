import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLE, ALL_ROLES, isEntryRole } from '../../src/core/roles.js';
import { ROLE_NAMES, ROLES } from '../../src/core/taxonomy.js';
import { compileModule } from '../../src/module/compiler.js';
import { createSupervisedModuleSpec, normalizeModuleSpec } from '../../src/module/spec.js';
import { createExecutionPlan, projectPositionInputs } from '../../src/module/execution-plan.js';

test('protocol role order and entry eligibility agree across taxonomy, spec, compiler and execution', async () => {
  assert.deepEqual(ALL_ROLES, ['Coordinator', 'Supervisor', 'Reviewer', 'Agent', 'Provisioner', 'Clerk']);
  assert.deepEqual(ALL_ROLES, Object.values(ROLE));
  assert.equal(ROLE_NAMES, ALL_ROLES);
  assert.deepEqual([...ROLES], ALL_ROLES);
  assert.deepEqual(ALL_ROLES.filter(isEntryRole), ['Coordinator', 'Supervisor', 'Agent']);
  for (const role of ALL_ROLES) {
    const spec = createSupervisedModuleSpec();
    if (role === ROLE.Supervisor) spec.entry = 'supervisor';
    else {
      spec.entry = 'start';
      spec.positions.start = { role };
      if (role === ROLE.Agent) spec.positions = { start: { role } };
    }
    if (isEntryRole(role)) {
      const plan = createExecutionPlan(await compileModule(spec));
      assert.equal(plan.positions[plan.module.entry].role, role);
    } else {
      assert.throws(() => normalizeModuleSpec(spec), /entry must be/);
      await assert.rejects(compileModule(spec), /entry must be/);
      assert.throws(() => createExecutionPlan(spec), /entry must be/);
    }
  }
});

test('native positions derive governance without flow slots, manual roster or role templates', () => {
  const spec = createSupervisedModuleSpec({ tools: { allow: ['read'], deny: [] } });
  spec.positions.verifier = { role: 'Agent', context: 'Verify only', tools: { allow: ['grep'], deny: [] } };
  const plan = createExecutionPlan(spec);
  assert.equal(plan.positions.verifier.prompt, 'Verify only');
  assert.equal(Object.hasOwn(plan.module, 'slots'), false);
  assert.equal(Object.hasOwn(plan.module, 'graph'), false);
  assert.equal(plan.roles.Provisioner, 'provisioner');
});
test('governance roles cannot receive execution tools or become ambiguous', () => {
  const spec = createSupervisedModuleSpec();
  spec.positions.supervisor.tools.allow = ['bash'];
  assert.throws(() => createExecutionPlan(spec), /cannot inherit/);
  spec.positions.supervisor.tools.allow = [];
  spec.positions.other = { role: 'Supervisor' };
  assert.throws(() => createExecutionPlan(spec), /Multiple Supervisor/);
});
test('declared consumption separates data, skill implementations and live handles', async () => {
  const spec = createSupervisedModuleSpec();
  spec.interface.inputs = { bus: { type: 'text' }, debug: { type: 'skill' }, peer: { type: 'agent' }, secret: { type: 'text' } };
  spec.positions.worker.consumes = ['bus', 'debug', 'peer'];
  spec.positions.reviewer.consumes = ['secret'];
  const ref = { id: 'debug', revision: 1, hash: 'a'.repeat(64) };
  const inputs = { bus: 'I2C', debug: ref, peer: { kind: 'handle', handle: 'peer-a' }, secret: 'private' };
  const projection = await projectPositionInputs(spec, 'worker', inputs, { resolve: async (_type, selected) => ({ ...selected, body: { context: 'debug', tools: {} } }) });
  assert.deepEqual(Object.keys(projection.inputs), ['bus', 'debug', 'peer']);
  assert.equal(projection.skills[0].entry.hash, ref.hash);
  assert.equal(projection.context[0].value, 'I2C');
  assert.equal(projection.handles.peer.handle, 'peer-a');
  assert.deepEqual(await projectPositionInputs(spec, 'reviewer', inputs), { inputs: {}, context: [], skills: [], handles: {} });
});

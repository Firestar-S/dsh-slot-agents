import test from 'node:test';
import assert from 'node:assert/strict';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

function fixture() {
  const module = createSupervisedModuleSpec({ id: 'assignment-registry' });
  const registry = new ModuleInstances({ moduleInstances: [], moduleCalls: [] });
  const instance = registry.instantiate({ ownerId: 'root', ownerGroupId: 'root', alias: 'team', module, moduleRef: null, bindings: {} });
  const call = registry.beginCall(instance.id, 'root', { objective: 'Validate the assignment index', inputs: {} });
  return { record: registry.record, callId: call.id };
}

const withAssignments = (record, callId, assignments) => {
  record.moduleCalls.find(call => call.id === callId).assignments = assignments;
  return record;
};

test('unknown persisted assignment operations fail closed with the exact name', () => {
  const { record, callId } = fixture();
  withAssignments(record, callId, [{ id: 'assignment-unknown', operation: 'wait', status: 'planned' }]);
  assert.throws(() => new ModuleInstances(record), /Unknown assignment operation "wait"/);
});

test('persisted assignment statuses are checked per operation', () => {
  for (const [operation, status] of [['work', 'completed'], ['hire', 'working'], ['release', 'awaiting-work']]) {
    const { record, callId } = fixture();
    withAssignments(record, callId, [{ id: 'assignment-status', operation, status }]);
    assert.throws(() => new ModuleInstances(record), new RegExp(`Invalid ${operation} assignment status "${status}"`));
  }
});

test('valid assignment operations keep their declared statuses', () => {
  const { record, callId } = fixture();
  withAssignments(record, callId, [
    { id: 'assignment-work', operation: 'work', status: 'accepted' },
    { id: 'assignment-hire', operation: 'hire', status: 'completed' },
    { id: 'assignment-release', operation: 'release', status: 'planned' },
  ]);
  assert.doesNotThrow(() => new ModuleInstances(record));
});

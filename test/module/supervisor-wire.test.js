import test from 'node:test';
import assert from 'node:assert/strict';
import { supervisorWire } from '../../src/runtime/supervisor-wire.js';

test('Supervisor: cold recovery, bounded deltas, live seats, intact evidence and contract changes', () => {
  const seat = {}, roster = { agentSeats: [{ agentId: 'a', busy: false, assignment: null }] };
  const base = { positions: [{ name: 'a', nativeToolContracts: [{ name: 'read', parameters: {} }] }], execution_scope: { integrate: false } };
  const value = { purpose: 'call', assignment: { callId: '1' }, positionContext: 'rules', outputContract: {}, inputs: base };
  const send = (member = seat) => supervisorWire(member, value, roster);
  assert.deepEqual(send().inputs.positions[0].nativeTools, ['read']);
  const result = { evidence: ['original'] };
  value.inputs = { workId: 'w', workResult: result, originalInputs: base };
  roster.agentSeats[0].busy = true;
  for (let i = 0; i < 5; i++) {
    const next = send();
    assert.equal(next.contextMode, 'delta');
    assert.equal(next.inputs.workResult, result);
    assert.equal(next.inputs.originalInputs.execution_scope.integrate, false);
    assert.equal(next.roster.agentSeats[0].busy, true);
    assert.equal(next.inputs.originalInputs.positions, undefined);
  }
  assert.equal(send().contextMode, 'snapshot');
  assert.equal(send({}).contextMode, 'snapshot');
  value.outputContract = { changed: true };
  assert.equal(send().contextMode, 'snapshot');
  value.assignment.callId = '2';
  assert.equal(send().contextMode, 'snapshot');
  assert.ok(base.positions[0].nativeToolContracts);
});

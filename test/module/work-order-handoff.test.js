import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { normalizeOutputs } from '../../src/module/ports.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const ports = { result: { type: 'object', required: true } };

test('normalizeOutputs wraps a single-port payload instead of rejecting it', () => {
  assert.deepEqual(normalizeOutputs(ports, { alpha_issues: [1, 2] }).result.value, { alpha_issues: [1, 2] });
  assert.deepEqual(normalizeOutputs(ports, { result: { ok: true } }).result.value, { ok: true });
});

test('normalizeOutputs lists the declared ports when the payload cannot fit', () => {
  const multi = { result: { type: 'object' }, notes: { type: 'object' } };
  assert.throws(() => normalizeOutputs(multi, { merged: [] }), error =>
    /declared output port/.test(error.message) && /result/.test(error.message) && /notes/.test(error.message));
  assert.throws(() => normalizeOutputs(multi, { result: {}, extra: 1 }), /received: result, extra/);
});

test('normalizeOutputs keeps a value-level error when the port itself is present', () => {
  assert.throws(() => normalizeOutputs({ result: { type: 'string', required: true } }, { result: { nested: true } }), /result/);
});

test('a Supervisor waiting on reviewed work yields instead of pausing the root', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const module = createSupervisedModuleSpec({ id: 'wait-yield' });
  module.positions.worker.outputs = { result: { type: 'object', required: true } };
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'wait' });
  const instanceId = created.instanceId;
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Plan the merged report and wait for it' });
  const worker = c.member('Agent', instanceId);

  await c.invoke('Supervisor', 'submit_plan', {
    operation: 'work',
    target: { agentId: worker.id },
    input: { objective: 'merge the two lists', steps: ['merge the two lists and rank by severity'], data: { alpha: [1], beta: [2] } },
  }, { instanceId, end: false });
  // A fresh delivery resets `submitted`; simulate that turn boundary. The plan is
  // still the only outstanding continuation, so ending the turn is the documented
  // "submit_plan, then stop" protocol and must not pause the root.
  const supervisor = c.member('Supervisor', instanceId);
  supervisor.submitted = false;
  supervisor.turnToolNames = [];
  await c.afterTurn('Supervisor', instanceId);
  assert.equal(c.root.record.paused, false, 'a waiting Supervisor does not pause the root');
  assert.equal(c.root.record.pauseReason, null);
  assert.ok((c.root.record.supervisorYields ?? []).some(y => y.waitingFor === 'work-assignment'), 'the yield records the pending work');

  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  assert.equal(worker.busy, true, 'the approved plan dispatches to the worker');
  const message = worker.row.messages.at(-1);
  assert.deepEqual(message.steps, ['merge the two lists and rank by severity'], 'free-text steps are delivered verbatim');
  assert.deepEqual(message.data, { alpha: [1], beta: [2] }, 'attached data is delivered verbatim');
  assert.equal(message.submission?.ports?.[0], 'result', 'the submission contract is visible');
});

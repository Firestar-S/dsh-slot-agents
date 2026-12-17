import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { MODULE_ROLE_PROMPTS } from '../../src/module/role-contracts.js';
import { ROLE } from '../../src/core/roles.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

function objectModule() {
  const module = createSupervisedModuleSpec({ id: 'compact-envelope' });
  module.interface.outputs = { result: { type: 'object', required: true } };
  module.positions.worker.outputs = structuredClone(module.interface.outputs);
  module.positions.supervisor.outputs = structuredClone(module.interface.outputs);
  return module;
}

async function plannedWork(c) {
  const entry = await c.library.put('modules', objectModule());
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'compact-envelope' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Produce a compact result' });
  const worker = c.member('Agent', created.instanceId);
  const plan = await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['produce'] } }, { instanceId: created.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: created.instanceId });
  return { instanceId: created.instanceId, callId: call.callId, worker, workId: plan.taskId };
}

test('submit_result compact result maps to a single object output port', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, workId } = await plannedWork(c);
  const compact = { summary: 'short result', findings: [{ title: 'one issue', severity: 'high', file: 'a.txt', location: 'line 1', quote: 'bad' }] };
  await c.invoke('Agent', 'submit_result', { outputs: {}, result: compact, summary: 'done' }, { instanceId });
  const stored = c.root.ledger.getTask(workId).result.outputs.result;
  assert.deepEqual(stored.value ?? stored, compact);
});

test('submit_result rejects outputs above 8 KB and accepts the bounded compact form', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId } = await plannedWork(c);
  await c.reject('Agent', 'submit_result', { outputs: { result: { blob: 'x'.repeat(9 * 1024) } }, summary: 'too large' },
    /keep the typed result under|compact result/, { instanceId });
});

test('submit_result rejects result and outputs together', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId } = await plannedWork(c);
  await c.reject('Agent', 'submit_result', { outputs: { result: { answer: 'x' } }, result: { summary: 'y' }, summary: 'both' },
    /either outputs or result/, { instanceId });
});

test('submit_report compact report maps to a single object output port', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, workId } = await plannedWork(c);
  await c.invoke('Agent', 'submit_result', { outputs: {}, result: { summary: 'work' }, summary: 'done' }, { instanceId });
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  const report = await c.invoke('Supervisor', 'submit_report', { outputs: {}, report: { summary: 'compact report', findings: [{ title: 'x' }] },
    workTaskIds: [workId], summary: 'compact report' }, { instanceId, verify: false });
  assert.equal(report.status, 'verifying');
  const review = c.member('Reviewer', instanceId).row.messages.at(-1);
  assert.equal(review.inputs.definition.context.workResults[0].taskId, workId);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const view = await c.invoke('Coordinator', 'inspect_call', { callId: report.callId ?? c.root.record.moduleCalls.at(-1).id });
  assert.equal(view.result.outputs.result.summary, 'compact report');
  assert.equal(view.result.workResults[0].taskId, workId);
});

test('submit_report rejects large outputs without a reference path', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const module = objectModule();
  const entry = await c.library.put('modules', module);
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'large-report' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Report too large' });
  await c.reject('Supervisor', 'submit_report', { outputs: { result: { blob: 'x'.repeat(5 * 1024) } }, summary: 'too large' },
    /must use workTaskIds, reportPath, or childCallIds|too large/i, { instanceId: created.instanceId });
});

test('submit_report rejects large outputs even when references are attached', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, workId } = await plannedWork(c);
  await c.invoke('Agent', 'submit_result', { outputs: {}, result: { summary: 'work' }, summary: 'done' }, { instanceId });
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  await c.reject('Supervisor', 'submit_report', { outputs: { result: { blob: 'x'.repeat(5 * 1024) } }, workTaskIds: [workId], summary: 'too large' },
    /keep outputs as a short summary/, { instanceId });
});

test('role prompts explicitly advertise compact results and report references', () => {
  assert.match(MODULE_ROLE_PROMPTS[ROLE.Supervisor], /workTaskIds/);
  assert.match(MODULE_ROLE_PROMPTS[ROLE.Supervisor], /reportPath/);
  assert.match(MODULE_ROLE_PROMPTS[ROLE.Supervisor], /compact report/);
  assert.match(MODULE_ROLE_PROMPTS[ROLE.Agent], /compact result/);
  assert.match(MODULE_ROLE_PROMPTS[ROLE.Agent], /result 与 outputs 互斥/);
});

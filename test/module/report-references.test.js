import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { MODULE_ROLE_PROMPTS } from '../../src/module/role-contracts.js';
import { sourceInventory } from '../../src/runtime/model-projection.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

test('merge inventory counts only accepted lists without guessing cross-source identity or copying rows', () => {
  const a = { callId: 'a', status: 'succeeded', acceptance: 'accepted', outputs: { rows: ['private', 'other'], note: 'text' } };
  const b = { ...a, callId: 'b', outputs: { rows: ['private'] } };
  assert.deepEqual(sourceInventory([a, { ...b, acceptance: 'pending' }]), {});
  assert.deepEqual(sourceInventory([a, { ...b, status: 'failed' }]), {});
  const inventory = sourceInventory([a, b]).sourceInventory;
  assert.deepEqual(inventory.lists, [{ callId: 'a', port: 'rows', length: 2 }, { callId: 'b', port: 'rows', length: 1 }]);
  assert.doesNotMatch(JSON.stringify(inventory), /private/);
});

test('merge handoffs preserve source semantics through execution, acceptance and post review', () => {
  const { Agent, Supervisor, Reviewer } = MODULE_ROLE_PROMPTS;
  assert.match(Agent, /去重键.*指定顺序.*原分类.*所有来源的证据定位/);
  assert.match(Agent, /除非规则明确要求，跨来源重复只是合并依据，不是新分类/);
  assert.match(Agent, /不得自创判定条件/);
  assert.match(Supervisor, /分类、去重键和排序规则传给执行者/);
  assert.match(Supervisor, /验收；合并结果须逐项核对原分类、排序和所有来源证据/);
  assert.match(Reviewer, /post 审核合并去重.*任务指定规则.*来源结果/);
  assert.match(Reviewer, /即使总数正确.*改类.*错序或漏证.*evidence-contradiction 拒绝/);
});

function reportModule(id) {
  const module = createSupervisedModuleSpec({ id });
  module.interface.outputs = { result: { type: 'object', required: true } };
  module.positions.worker.outputs = structuredClone(module.interface.outputs);
  module.positions.supervisor.outputs = structuredClone(module.interface.outputs);
  return module;
}

/** One reviewed, accepted work assignment and a running call. */
async function acceptedWork(c) {
  const entry = await c.library.put('modules', reportModule('report-refs'));
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'report-refs' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Produce one accepted work result' });
  const worker = c.member('Agent', created.instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: ['produce the result'] } }, { instanceId: created.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: created.instanceId });
  await c.invoke('Agent', 'submit_result', { outputs: { result: { answer: 'accepted work result' } }, summary: 'work done' }, { instanceId: created.instanceId });
  const workId = c.member('Supervisor', created.instanceId).row.messages.at(-1).inputs.workId;
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId: created.instanceId, end: false });
  return { instanceId: created.instanceId, callId: call.callId, workId };
}

test('submit_report attaches accepted work results by reference instead of inlining them', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, callId, workId } = await acceptedWork(c);
  await c.reject('Supervisor', 'submit_report', { outputs: { result: { summary: 'short' } }, workTaskIds: ['no-such-work'] },
    /work assignments of this call/, { instanceId });
  const report = await c.invoke('Supervisor', 'submit_report', {
    outputs: { result: { summary: 'short report; details attached by reference' } },
    workTaskIds: [workId], summary: 'short report',
  }, { instanceId, verify: false });
  assert.equal(report.status, 'verifying');
  const reviewPayload = c.member('Reviewer', instanceId).row.messages.at(-1);
  assert.equal(reviewPayload.inputs.definition.context.workResults[0].taskId, workId, 'Reviewer projection carries the referenced work result');
  assert.match(reviewPayload.inputs.definition.context.referencePolicy, /do not require the same content to be duplicated in outputs/);
  assert.match(MODULE_ROLE_PROMPTS.Reviewer, /definition\.context\.workResults/);
  assert.match(MODULE_ROLE_PROMPTS.Reviewer, /不得按 missing-acceptance 拒绝/);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const view = await c.invoke('Coordinator', 'inspect_call', { callId });
  assert.equal(view.result.workResults.length, 1);
  assert.equal(view.result.workResults[0].taskId, workId);
  assert.equal(view.result.workResults[0].outputs.result.answer, 'accepted work result');
  assert.equal(view.result.outputs.result.summary, 'short report; details attached by reference');
});

test('submit_report loads a workspace-relative JSON report artifact and declares it', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, callId, workId } = await acceptedWork(c);
  await writeFile(join(c.workspace, 'report.json'), JSON.stringify({ result: { answer: 'from the artifact' } }));
  const report = await c.invoke('Supervisor', 'submit_report', {
    outputs: {}, reportPath: 'report.json', workTaskIds: [workId], summary: 'artifact report',
  }, { instanceId, verify: false });
  assert.equal(report.status, 'verifying');
  const artifact = await c.invoke('Reviewer', 'inspect_artifact', { path: 'report.json', maxBytes: 1024 }, { instanceId, end: false });
  assert.match(artifact.text, /from the artifact/);
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId });
  const view = await c.invoke('Coordinator', 'inspect_call', { callId });
  assert.equal(view.result.outputs.result.answer, 'from the artifact');
  assert.equal(view.result.reportPath, 'report.json');
  assert.deepEqual(view.result.artifacts, ['report.json']);
  assert.equal(view.result.workResults[0].taskId, workId);
});

test('submit_report rejects a non-array workTaskIds before dispatch', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId } = await acceptedWork(c);
  await c.reject('Supervisor', 'submit_report', { outputs: {}, workTaskIds: 'task-1' },
    /workTaskIds/, { instanceId });
});

test('submit_report gives report-specific guidance when the envelope is oversized', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId } = await acceptedWork(c);
  await assert.rejects(c.invoke('Supervisor', 'submit_report', {
    outputs: { result: { blob: 'x'.repeat(17 * 1024) } }, summary: 'too large',
  }, { instanceId, end: false }), error => {
    assert.match(error.message, /HANDOFF_TOO_LARGE/);
    assert.match(error.message, /workTaskIds/);
    assert.match(error.message, /reportPath/);
    return true;
  });
});

test('submit_report rejects an escaping reportPath and mixed outputs/reportPath', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const { instanceId, workId } = await acceptedWork(c);
  await c.reject('Supervisor', 'submit_report', { outputs: {}, reportPath: '../outside.json' },
    /escapes the workspace/, { instanceId });
  await c.reject('Supervisor', 'submit_report', { outputs: { result: { summary: 'inline' } }, reportPath: 'report.json' },
    /either non-empty outputs or reportPath/, { instanceId });
  void workId;
});

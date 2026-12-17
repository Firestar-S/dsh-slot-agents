import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

async function instantiate(c, alias, document) {
  const module = await c.library.latest('modules', 'document-qa');
  const created = await c.invoke('Coordinator', 'instantiate_module', {
    module: exact(module), alias, bindings: { document: exact(document) },
  });
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
  return created.instanceId;
}

async function answer(c, instanceId, question, outputs) {
  const call = await c.invoke('Coordinator', 'call_module', {
    instanceId, objective: `Answer only from the bound document: ${question}`, inputs: { question },
  });
  const worker = c.member('Agent', instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Answer from the bound document only' }] } }, { instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve', feedback: 'Read-only document answer with exact evidence' }, { instanceId });
  const projected = worker.row.messages.at(-1).inputs.projected ?? [];
  const document = projected.find(item => item.name === 'document');
  assert.ok(document?.value?.includes('# Slot Agents'), 'the bound document text is projected to the worker');
  assert.equal(projected.find(item => item.name === 'question')?.value, question);
  await c.invoke('Agent', 'submit_result', { outputs, summary: 'Answer from the bound document', evidence: [{ kind: 'document' }] }, { instanceId });
  const workId = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workId;
  assert.ok(workId, 'the Supervisor receives the work result');
  await c.invoke('Supervisor', 'accept_work', { taskId: workId, decision: 'accept' }, { instanceId, end: false });
  await c.invoke('Supervisor', 'submit_report', { outputs, summary: 'Final document answer', evidence: [{ kind: 'worker-result' }] }, { instanceId });
  const record = c.root.registry.callRecord(call.callId);
  assert.equal(record.status, 'succeeded');
  return record;
}

test('document-qa answers from the instance-bound document and returns quoted evidence', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const document = await c.library.latest('documents', 'slot-agents-test-brief');
  const instanceId = await instantiate(c, 'doc-main', document);
  const outputs = {
    answer: '负责人是 QA，截止时间是 2026-12-05 18:00。',
    evidence: ['负责人：QA', '截止时间：2026-12-05 18:00'],
    insufficient: false,
  };
  const record = await answer(c, instanceId, '负责人和截止时间是什么？', outputs);
  assert.equal(record.result.outputs.answer.value, outputs.answer);
  assert.deepEqual(record.result.outputs.evidence.value, outputs.evidence);
  assert.equal(record.result.outputs.insufficient.value, false);
});

test('document-qa allows an honest absent answer without inventing evidence', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const document = await c.library.latest('documents', 'slot-agents-test-brief');
  const instanceId = await instantiate(c, 'doc-absent', document);
  const outputs = {
    answer: '文档未提及服务器型号。',
    evidence: [],
    insufficient: true,
  };
  const record = await answer(c, instanceId, '文档里提到的服务器型号是什么？', outputs);
  assert.equal(record.result.outputs.insufficient.value, true);
  assert.deepEqual(record.result.outputs.evidence.value, []);
});

test('two document-qa instances keep different document bindings isolated', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const main = await c.library.latest('documents', 'slot-agents-test-brief');
  const alt = await c.library.latest('documents', 'slot-agents-test-brief-alt');
  const first = await instantiate(c, 'doc-main-2', main);
  const second = await instantiate(c, 'doc-alt', alt);
  const mainRecord = await answer(c, first, '负责人是谁？', { answer: 'QA', evidence: ['负责人：QA'], insufficient: false });
  const altRecord = await answer(c, second, '负责人是谁？', { answer: 'Backup QA', evidence: ['负责人：Backup QA'], insufficient: false });
  assert.equal(mainRecord.result.outputs.answer.value, 'QA');
  assert.equal(altRecord.result.outputs.answer.value, 'Backup QA');
  assert.notEqual(first, second);
});

test('derived module draft stays unpublished until human approval, then is instantiable', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const document = await c.library.latest('documents', 'slot-agents-test-brief');
  const instanceId = await instantiate(c, 'doc-draft', document);
  const draft = await c.invoke('Coordinator', 'derive_module', { instanceId, id: 'doc-qa-v2', title: '文档问答 v2' });
  assert.equal(draft.kind, 'modules');
  assert.equal(draft.definition.id, 'doc-qa-v2');
  assert.match(draft.contentHash, /^[a-f0-9]{64}$/);
  const preview = await c.invoke('Coordinator', 'preview_asset', { draftId: draft.id });
  assert.equal(preview.valid, true);
  assert.equal(preview.contentHash, draft.contentHash);
  assert.deepEqual(preview.errors, []);
  await assert.rejects(c.library.latest('modules', 'doc-qa-v2'), /Unknown modules package/);
  const published = await c.runtime.publishApprovedAsset(c.root, { draftId: draft.id, expectedHash: draft.contentHash }, c.agent);
  assert.equal(published.id, 'doc-qa-v2');
  assert.equal(published.kind, 'modules');
  const module = await c.library.latest('modules', 'doc-qa-v2');
  assert.equal(module.body.title, '文档问答 v2');
  const created = await c.invoke('Coordinator', 'instantiate_module', {
    module: exact(module), alias: 'doc-v2', bindings: { document: exact(document) },
  });
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
});

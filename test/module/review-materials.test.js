import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { conversation } from '../support/conversation.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';
import { reviewMaterials } from '../../src/runtime/review-materials.js';

async function fixture(t) {
  const c = await conversation(t, { seed: false });
  const module = createSupervisedModuleSpec({ id: 'field-review' });
  const { id, revision, hash } = await c.library.put('modules', module);
  const { instanceId } = await c.invoke('Coordinator', 'instantiate_module', { module: { id, revision, hash }, alias: 'field-review' });
  await c.invoke('Provisioner', 'fulfill_provision');
  const { callId } = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Review the revised scene' });
  const invoke = (role, tool, args, options = {}) => c.invoke(role, tool, args, { instanceId, verify: false, ...options });
  const feedback = [{ messageId: 'feedback', taskId: 'project', excerpt: 'Compare lines 4 and 6', truncated: false }];
  c.root.context.feedbackForCall = key => key === callId ? feedback : [];
  const reviewer = c.member('Reviewer', instanceId);
  const inspect = (path, options = {}) => invoke('Reviewer', 'inspect_artifact', { path, ...options }, { end: false });
  await invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: c.member('Agent', instanceId).id }, input: { steps: ['prepare adjacent lines'] } });
  const pre = reviewer.row.messages.at(-1).inputs;
  assert.deepEqual(pre.userFeedback, feedback);
  assert.equal(pre.reviewMaterials, undefined);
  await assert.rejects(inspect('base.txt'), /pending final report/);
  await invoke('Reviewer', 'submit_review', { verdict: 'approve' });
  await invoke('Agent', 'submit_result', { outputs: {}, artifacts: [{ path: 'base.txt', version: 'V3' }], evidence: [{ file: 'adjacent.txt' }] });
  const taskId = c.member('Supervisor', instanceId).row.messages.at(-1).inputs.workId;
  await invoke('Supervisor', 'accept_work', { taskId, decision: 'accept' }, { end: false });
  await invoke('Supervisor', 'submit_report', { outputs: {}, artifacts: ['after.png', 'linked/a.txt', 'missing.txt'] });
  const post = reviewer.row.messages.at(-1).inputs;
  assert.deepEqual(post.userFeedback, feedback);
  assert.deepEqual(post.reviewMaterials.items[0], { source: 'work', id: taskId, path: 'base.txt', version: 'V3' });
  return { c, invoke, inspect };
}

test('post-review checks independent accepted work and keeps its exact scope after a clarification', async t => {
  const { c, invoke, inspect } = await fixture(t);
  await writeFile(join(c.workspace, 'base.txt'), 'abcdefgh');
  await writeFile(join(c.workspace, 'adjacent.txt'), 'previous and next lines');
  await writeFile(join(c.workspace, 'after.png'), 'not visual proof');
  const result = await inspect('./base.txt', { offset: 2, maxBytes: 4 });
  assert.equal(result.text, 'cdef');
  assert.equal(result.untrusted, true);
  assert.equal(result.truncated, true);
  assert.equal((await inspect('after.png')).verified, false);
  const { requestId } = await invoke('Reviewer', 'submit_request', { type: 'clarification', reason: 'Which adjacent text supports the claim?' });
  await invoke('Supervisor', 'resolve_request', { requestId, decision: 'adjacent.txt, or extra.txt' });
  assert.equal((await inspect('adjacent.txt')).text, 'previous and next lines');
  await assert.rejects(inspect('extra.txt'), /not declared/);
  await invoke('Reviewer', 'submit_review', { verdict: 'reject', blockingIssues: [{ clause: 'unverified-claim', reason: 'Unverified visual change', fix: 'Supply evidence' }] });
});

test('review rejects traversal, undeclared siblings, directory links and missing artifacts', async t => {
  const { c, inspect } = await fixture(t);
  const actual = join(c.workspace, 'other');
  await mkdir(actual);
  await writeFile(join(actual, 'a.txt'), 'private');
  await symlink(actual, join(c.workspace, 'linked'), 'junction');
  await assert.rejects(inspect('../outside.txt'), /escapes/);
  await assert.rejects(inspect('library/task-record/root/root.json'), /Internal records/);
  await assert.rejects(inspect('other/a.txt'), /not declared/);
  await assert.rejects(inspect('linked/a.txt'), /unsafe/);
  await assert.rejects(inspect('missing.txt'), /not found/);
});

test('preview and accepted direct-child materials are bounded, not arbitrary outputs or sibling calls', () => {
  const call = { id: 'c', previews: [{ path: 'preview.html', version: 'v4', verificationGap: 'not run' }] };
  const child = { id: 'd', parentCallId: 'c', status: 'succeeded', acceptance: 'accepted', result: { artifacts: ['child.txt'], outputs: { path: 'private' } } };
  const root = { record: { moduleCalls: [child, { ...child, id: 'q', acceptance: 'pending' }, { ...child, id: 'z', parentCallId: 'other' }] } };
  const materials = reviewMaterials(root, call, { artifacts: Array.from({ length: 60 }, (_, i) => `p${i}`) });
  assert.equal(materials.truncated, true);
  assert.equal(materials.items.length, 32);
  assert.deepEqual(materials.items.slice(0, 2), [{ source: 'preview', id: 'c', ...call.previews[0] }, { source: 'child', id: 'd', path: 'child.txt' }]);
  assert.ok(materials.items.slice(2).every(item => item.source === 'report'));
});

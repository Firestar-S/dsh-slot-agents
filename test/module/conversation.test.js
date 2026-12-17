import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { conversation, runReviewedCall } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });
const LINES = ['00000001', '00000002', '00000003', '00000004'];

async function fixtureData(c, files) {
  const dir = join(c.workspace, 'data');
  await mkdir(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) await writeFile(join(dir, name), text);
  return 'data';
}

test('wrong model arguments are rejected atomically with actionable hints', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'validate-with-loaded-skill');
  const skill = await c.library.latest('skills', 'sum-check');
  const before = c.state();

  await c.reject('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'typo',
    bindings: { validationSkill: { id: skill.id, revision: String(skill.revision), hash: skill.hash } } }, /received string: 1/);
  await c.reject('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'fabricated',
    bindings: { validationSkill: { id: skill.id, revision: skill.revision, hash: '0'.repeat(64) } } }, /do not guess the hash/);
  await c.reject('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'discovery-card',
    bindings: { validationSkill: { kind: 'skills', ref: exact(skill) } } }, /discovery source card|exact reference/);
  assert.deepEqual(c.state(), before, 'failed attempts leave no instance, call or task behind');
  assert.equal(c.root.record.paused, false);

  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'validator',
    bindings: { validationSkill: exact(skill) } });
  assert.equal(c.root.registry.instance(created.instanceId).status, 'creating');
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
});

test('a paused root still lets the Coordinator inspect, but not act', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  await c.pause();
  const modules = await c.invoke('Coordinator', 'list_modules', { query: 'validate' });
  assert.ok(modules.modules.some(module => module.id === 'validate-with-loaded-skill'));
  const facts = await c.invoke('Coordinator', 'inspect_recovery');
  assert.equal(facts.paused, true);
  const entry = await c.library.latest('modules', 'supervised-team');
  await c.reject('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'while-paused', bindings: {} }, /Unauthorized|denied/i);
  await c.invoke('Coordinator', 'recover_root', { decision: 'resume-queued', reason: 'Only inspection happened' });
  assert.equal(c.root.record.paused, false);
});

test('user soft pause blocks new Coordinator work but keeps in-flight role work alive', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'validate-with-loaded-skill');
  const skill = await c.library.latest('skills', 'sum-check');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'paused',
    bindings: { validationSkill: exact(skill) } });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.runtime.setUserPaused(c.root, true);
  assert.equal(c.runtime.status('root').userPaused, true);
  const before = c.state();
  await c.reject('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'blocked', inputs: { target: 'data/*.txt' } }, /paused by the user/);
  await c.reject('Coordinator', 'query_clerk', { scope: 'modules', query: 'blocked' }, /paused by the user/);
  await c.reject('Coordinator', 'ask_secretary', { objective: 'blocked' }, /paused by the user/);
  assert.deepEqual(c.state(), before, 'blocked attempts leave no call, query or task behind');

  await c.runtime.setUserPaused(c.root, false);
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'run', inputs: { target: 'data/*.txt' } });
  assert.equal(c.root.registry.callRecord(call.callId).status, 'running');
  await c.runtime.setUserPaused(c.root, true);
  const query = await c.invoke('Supervisor', 'query_clerk', { scope: 'modules', query: 'in-flight lookup' }, { instanceId: created.instanceId, end: false });
  assert.match(query.queryId, /^query-/);
  assert.equal(c.root.registry.callRecord(call.callId).status, 'running', 'in-flight call is not cancelled by user pause');
  await c.runtime.setUserPaused(c.root, false);
});

test('golden user flow: validate real files with a seeded module and real skill subprocess', { timeout: 30000 }, async t => {
  const c = await conversation(t);
  const pass = [...LINES, '0000000A'].join('\n'), fail = [...LINES, '0000000B'].join('\n');
  const target = await fixtureData(c, { 'pass.txt': pass, 'fail.txt': fail });
  const before = Object.fromEntries(await Promise.all(Object.keys({ 'pass.txt': 1, 'fail.txt': 1 }).map(async name =>
    [name, createHash('sha256').update(await readFile(join(c.workspace, target, name))).digest('hex')])));

  const module = await c.library.latest('modules', 'validate-with-loaded-skill');
  const skill = await c.library.latest('skills', 'sum-check');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(module), alias: 'validator',
    bindings: { validationSkill: exact(skill) } });
  await c.invoke('Provisioner', 'fulfill_provision');

  const { call, worker } = await runReviewedCall(c, {
    instanceId: created.instanceId, objective: 'Validate data directory', inputs: { target }, worker: async member => {
      assert.deepEqual([...member.row.options.nativeTools].sort(), ['glob', 'read']);
      const check = member.row.options.tools.find(item => item.name !== 'submit_result' && item.name.includes('check'));
      assert.ok(check, 'the bound skill tool is materialized for the Agent');
      const names = (await readdir(join(c.workspace, target))).sort();
      const results = [];
      for (const name of names) {
        const text = await readFile(join(c.workspace, target, name), 'utf8');
        const result = await check.execute({ text }, { agent: member.row.agent, signal: new AbortController().signal });
        results.push({ path: `${target}/${name}`, verdict: result.verdict, ...(result.errors[0] ? { errorCode: result.errors[0].code } : {}) });
      }
      const bad = results.find(item => item.verdict !== 'pass');
      const last = await check.execute({ text: await readFile(join(c.workspace, target, 'fail.txt'), 'utf8') }, { agent: member.row.agent, signal: new AbortController().signal });
      return { verdict: bad ? 'fail' : 'pass', files: results, errors: bad ? [] : [], evidence: last.evidence };
    },
  });

  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded');
  const accepted = await c.invoke('Coordinator', 'accept_output', { callId: call.callId, decision: 'accept', reason: 'Verdicts match the real tool output' });
  assert.equal(accepted.acceptance, 'accepted');
  const record = c.root.registry.callRecord(call.callId);
  assert.equal(record.result.outputs.verdict.value, 'fail');
  assert.deepEqual(record.result.outputs.files.value.map(item => item.verdict).sort(), ['fail', 'pass']);
  assert.equal(worker.row.disposed, false, 'the declared seat stays alive and idle after a terminal call');
  assert.equal(worker.busy, false);
  assert.equal(worker.callId, null);

  const after = Object.fromEntries(await Promise.all(Object.keys(before).map(async name =>
    [name, createHash('sha256').update(await readFile(join(c.workspace, target, name))).digest('hex')])));
  assert.deepEqual(after, before, 'validated files are never modified');
});

test('a provisioning failure is reported, does not pause the root, and can be retried', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'retry-me', bindings: {} });
  const provisioner = c.runtime.members.get(c.root.record.rootProvisionerId);
  const original = c.adapter.createRole;
  let failed = false;
  c.adapter.createRole = async options => {
    if (!failed && options.role === 'Provisioner') { failed = true; throw new Error('injected role factory failure'); }
    return original(options);
  };
  await assert.rejects(c.invoke('Provisioner', 'fulfill_provision', {}, { end: false }), /injected role factory failure/);
  await c.afterTurn('Provisioner');
  assert.equal(c.root.record.paused, false);
  assert.equal(c.followups('instance-failed').length, 1);
  assert.equal(c.root.registry.instance(created.instanceId).status, 'creating');
  assert.deepEqual(c.root.registry.instance(created.instanceId).provisionFailures.map(item => /injected/.test(item.message)), [true]);

  c.adapter.createRole = original;
  await c.invoke('Coordinator', 'retry_instantiation', { instanceId: created.instanceId });
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
  assert.equal(c.runtime.instanceSessions(c.root, created.instanceId).filter(member => member.role === 'Reviewer').length, 1);
});

test('retry_instantiation re-dispatches a creation that has no pending delivery', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'stale', bindings: {} });
  // Simulate the old failure mode: the provisioning delivery vanished without a
  // recorded failure, leaving a creating instance with no pending work behind.
  const provisioner = c.runtime.members.get(c.root.record.rootProvisionerId);
  provisioner.busy = false; provisioner.assignment = null; provisioner.deliveryId = null;
  for (const delivery of c.root.record.deliveries) delivery.state = 'cancelled';
  await c.runtime.save(c.root);
  const retried = await c.invoke('Coordinator', 'retry_instantiation', { instanceId: created.instanceId });
  assert.equal(retried.status, 'creating');
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
});

test('conversation harness keeps role contexts isolated', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'isolated', bindings: {} });
  await c.invoke('Provisioner', 'fulfill_provision');
  const supervisor = c.member('Supervisor', created.instanceId), reviewer = c.member('Reviewer', created.instanceId);
  assert.notEqual(supervisor.id, reviewer.id);
  assert.equal(supervisor.row.options.prompt === reviewer.row.options.prompt, false, 'roles use distinct prompts');
  const seen = c.adapter.messages.filter(message => message.id === reviewer.id);
  assert.equal(seen.length, 0, 'reviewer never received the supervisor handoff');
});

test('a Provisioner that forgets its handoff is reminded once instead of pausing the root', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'forgetful', bindings: {} });
  await c.afterTurn('Provisioner');
  assert.equal(c.root.record.paused, false, 'one forgotten handoff does not pause the root');
  assert.equal(c.root.record.retries.length, 1);
  assert.equal(c.root.record.retries[0].attempt, 1);
  const provisioner = c.runtime.members.get(c.root.record.rootProvisionerId);
  assert.equal(provisioner.assignment.retried, 1, 'the same work is re-delivered with a retry marker');
  const retried = c.root.record.deliveries.filter(delivery => delivery.sessionId === provisioner.id && delivery.state === 'sent');
  assert.equal(retried.at(-1).reminder.includes('typed handoff'), true);
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
  assert.equal(c.root.record.paused, false);
});

test('a second forgotten instantiation handoff settles the attempt without pausing the root', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'twice', bindings: {} });
  await c.afterTurn('Provisioner');
  await c.afterTurn('Provisioner');
  assert.equal(c.root.record.paused, false, 'a provisioning handoff miss never freezes the root');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'creating', 'the half-built instance stays retryable');
  assert.match(c.followups('instance-failed').at(-1).error, /typed handoff/);
  const retried = await c.invoke('Coordinator', 'retry_instantiation', { instanceId: created.instanceId });
  assert.equal(retried.status, 'creating');
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.root.registry.instance(created.instanceId).status, 'idle');
});

async function reviewedAgentCall(c, alias) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Plan then execute', inputs: {} });
  const worker = c.member('Agent', created.instanceId);
  await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Do the work' }] } }, { instanceId: created.instanceId });
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: created.instanceId });
  return { created, call, worker };
}

test('an Agent handoff miss gets one submission-only retry instead of replaying work', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const { created, call, worker } = await reviewedAgentCall(c, 'agent-retry');
  assert.equal(worker.busy, true);
  await c.afterTurn('Agent', created.instanceId);
  assert.equal(c.root.record.paused, false, 'a missing Agent handoff does not freeze the root');
  assert.equal(worker.row.submissionOnly, true, 'the Host locks business tools for the retry turn');
  assert.equal(worker.busy, true, 'the submission-only retry is already delivered');
  const retries = c.root.record.retries ?? [];
  assert.equal(retries.length, 1);
  assert.equal(retries[0].mode, 'submission-only');
  const retry = c.root.record.deliveries.filter(delivery => delivery.sessionId === worker.id && delivery.state === 'sent').at(-1);
  assert.equal(retry.assignment.submissionOnly, true);
  assert.match(retry.reminder, /disabled business tools/);
  await c.reject('Agent', 'peer_message', { handle: 'h', message: 'x' }, /SUBMISSION_ONLY/, { instanceId: created.instanceId });
  await c.invoke('Agent', 'submit_result', { outputs: { result: { ok: true } }, summary: 'finished' }, { instanceId: created.instanceId });
  assert.equal(worker.row.submissionOnly, false, 'the lockdown is lifted after the retry turn');
  const work = c.root.registry.callRecord(call.callId).assignments.find(assignment => assignment.operation === 'work');
  assert.equal(work.status, 'awaiting-work', 'the retried handoff landed and the Supervisor can accept it');
});

test('a repeated Agent handoff miss supersedes the work without pausing the root', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const { created, call, worker } = await reviewedAgentCall(c, 'agent-failed');
  await c.afterTurn('Agent', created.instanceId);
  await c.runtime.afterTurn(worker, { data: { reason: { kind: 'completed' } } }); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'an Agent handoff failure is call-scoped, never root-scoped');
  const recorded = c.root.registry.callRecord(call.callId);
  const work = recorded.assignments.find(assignment => assignment.operation === 'work');
  assert.equal(work.status, 'superseded');
  assert.equal(recorded.planRevisions, 1);
  assert.equal(c.root.record.agentFailures.length, 1);
  assert.equal(worker.row.submissionOnly, false, 'a failed retry turn still lifts the lockdown');
  const handback = c.followups().at(-1);
  assert.equal(handback.inputs.workFailed.taskId, work.taskId);
  assert.match(handback.inputs.workFailed.reason, /typed handoff/);
  assert.equal(c.root.registry.instance(created.instanceId).status, 'busy', 'the call keeps its serial seat');
  // The handed-back Supervisor can plan the replacement in the same live call.
  const replanned = await c.invoke('Supervisor', 'submit_plan', { operation: 'work', target: { agentId: worker.id }, input: { steps: [{ objective: 'Retry with a smaller step' }] } }, { instanceId: created.instanceId });
  assert.equal(replanned.status, 'awaiting-review');
  await c.invoke('Reviewer', 'submit_review', { verdict: 'approve' }, { instanceId: created.instanceId });
  assert.equal(worker.busy, true, 'a fresh reviewed plan reuses the idle seat');
  assert.equal(c.root.record.paused, false);
});

test('an exhausted plan budget pauses only the call and tells the Coordinator', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const { created, call, worker } = await reviewedAgentCall(c, 'agent-budget');
  await c.afterTurn('Agent', created.instanceId);
  c.root.registry.callRecord(call.callId).planRevisions = 3;
  await c.runtime.afterTurn(worker, { data: { reason: { kind: 'completed' } } }); await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'the root stays live even when one call cannot be replanned');
  const recorded = c.root.registry.callRecord(call.callId);
  assert.equal(recorded.status, 'paused');
  assert.equal(recorded.planRevisions, 4);
  const notice = c.followups('call-paused').at(-1);
  assert.match(notice.note, /call is paused/);
  assert.equal(c.root.registry.instance(created.instanceId).status, 'busy');
});

test('a malformed Agent terminal submission is retried submission-only, not paused', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const { worker } = await reviewedAgentCall(c, 'agent-malformed');
  await c.runtime.afterTurn(worker, { data: { reason: { kind: 'error', error: { code: 'MALFORMED_RESPONSE', message: 'DeepSeek Messages stream: tool input is invalid JSON' } } } });
  await c.drain(c.runtime);
  assert.equal(c.root.record.paused, false, 'a serialization slip never freezes unrelated calls');
  assert.equal(worker.row.submissionOnly, true);
  const retries = c.root.record.retries ?? [];
  assert.equal(retries.length, 1);
  assert.equal(retries[0].mode, 'submission-only');
  const retry = c.root.record.deliveries.filter(delivery => delivery.sessionId === worker.id && delivery.state === 'sent').at(-1);
  assert.match(retry.reminder, /JSON compact and valid/);
});

test('a non-handoff Agent Host error still fails closed', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const { worker } = await reviewedAgentCall(c, 'agent-host-error');
  await c.runtime.afterTurn(worker, { data: { reason: { kind: 'error', error: { code: 'UNKNOWN', message: 'agent has no provider/model' } } } });
  await c.drain(c.runtime);
  assert.equal(c.root.record.paused, true);
  assert.match(c.root.record.pauseReason, /Agent Host error:.*no provider\/model/);
  assert.equal(worker.row.submissionOnly, false);
});

test('a registry failure after ledger completion pauses for reconciliation', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const schema = { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false };
  const entry = await c.library.put('modules', {
    format: 'slot-agents/module', version: 1, id: 'leaf-registry-failure', entry: 'worker',
    interface: { inputs: { question: { type: 'string', required: true, binding: 'call' } }, outputs: { answer: { type: 'object', required: true, schema } } },
    positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] }, consumes: ['question'] } },
  });
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'leaf-fail' });
  await c.invoke('Provisioner', 'fulfill_provision');
  await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Answer directly', inputs: { question: 'q' } });
  const complete = c.root.registry.complete;
  c.root.registry.complete = () => { throw new Error('registry write failed'); };
  try {
    await assert.rejects(c.invoke('Agent', 'submit_result', { outputs: { answer: { text: 'leaf' } }, summary: 'Leaf answer' }, { instanceId: created.instanceId }), /registry write failed/);
  } finally { c.root.registry.complete = complete; }
  assert.equal(c.root.record.paused, true);
  assert.match(c.root.record.pauseReason, /lifecycle reconciliation required/);
});
test('a leaf module is a single Agent entry with no planning, review or provisioning ring', { timeout: 20000 }, async t => {
  const c = await conversation(t);
  const schema = { type: 'object', required: ['text'], properties: { text: { type: 'string' } }, additionalProperties: false };
  const entry = await c.library.put('modules', {
    format: 'slot-agents/module', version: 1, id: 'leaf-echo', entry: 'worker',
    interface: { inputs: { question: { type: 'string', required: true, binding: 'call' } }, outputs: { answer: { type: 'object', required: true, schema } } },
    positions: { worker: { role: 'Agent', tools: { allow: [], deny: [] }, consumes: ['question'] } },
  });
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias: 'leaf' });
  await c.invoke('Provisioner', 'fulfill_provision');
  assert.equal(c.runtime.roleMember(c.root, created.instanceId, 'Supervisor'), undefined);
  assert.equal(c.runtime.roleMember(c.root, created.instanceId, 'Reviewer'), undefined);
  const seat = c.member('Agent', created.instanceId);
  assert.ok(seat, 'the entry Agent is the whole team');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Answer directly', inputs: { question: 'q' } });
  assert.equal(seat.busy, true, 'the entry Agent receives the call without a planning round');
  await c.invoke('Agent', 'submit_result', { outputs: { answer: { text: 'leaf' } }, summary: 'Leaf answer' }, { instanceId: created.instanceId });
  assert.equal(c.root.registry.callRecord(call.callId).status, 'succeeded');
  assert.equal(c.root.registry.callRecord(call.callId).acceptance, 'pending');
  await c.invoke('Coordinator', 'accept_output', { callId: call.callId, decision: 'accept' });
  assert.equal(c.root.registry.output(call.callId).outputs.answer.value.text, 'leaf');
  const second = await c.invoke('Coordinator', 'call_module', { instanceId: created.instanceId, objective: 'Answer again', inputs: { question: 'q2' } });
  assert.equal(c.member('Agent', created.instanceId).id, seat.id, 'the declared entry seat is reused');
  await c.invoke('Agent', 'submit_result', { outputs: { answer: { text: 'again' } } }, { instanceId: created.instanceId });
  assert.equal(c.root.registry.callRecord(second.callId).status, 'succeeded');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';
import { pairSpec, readerSpec } from '../../scripts/seed-parallel-read.mjs';
import { parallelReadView } from '../../src/runtime/parallel-read.js';
import { compileModule } from '../../src/module/compiler.js';
import { validateModuleRecord } from '../../src/runtime/module-state.js';
import { inspectRecovery } from '../../src/runtime/module-recovery.js';

const exact = ({id, revision, hash}) => ({id, revision, hash});
const approve = { verdict: 'approve' };
const report = { outputs: { comparison: '共同点和分歧，供人选择。' } };
const material = '一座桥有两端。';
async function setup(t) {
  const c = await conversation(t);
  const leaf = await c.library.put('modules', readerSpec());
  const pair = await c.library.put('modules', pairSpec(leaf));
  const {instanceId} = await c.invoke('Coordinator', 'instantiate_module', {module: exact(pair), alias: 'compare'});
  await c.invoke('Provisioner', 'fulfill_provision');
  const start = async text => {
    const {callId} = await c.invoke('Coordinator', 'call_module', {instanceId, objective: 'SECRET_GOAL', constraints: ['SECRET_HINT'], inputs: { material: text }});
    return c.root.registry.callRecord(callId);
  };
  const review = () => c.invoke('Reviewer', 'submit_review', approve, {instanceId});
  const read = async (child, observation) => {
    const member = c.runtime.members.get(child.witnessSessionId);
    const entry = member.row.options.tools.find(t => t.name === 'submit_result');
    return c.invoke('Agent', 'submit_result', {outputs:{observation}}, {toolRef:{member,entry}});
  };
  const decide = (child, extra = {}, end = false) => c.invoke('Supervisor', 'accept_output', {callId:child.id, decision:'accept', ...extra}, {instanceId,end});
  const launch = async () => {
    const parent = await start(material);
    for (let i=0; i<2; i++) {
      assert.equal(c.member('Supervisor',instanceId).busy, false, JSON.stringify(c.root.record.deliveries.at(-1)?.failure));
      await review();
      await c.invoke('Provisioner', 'fulfill_provision', {}, {instanceId});
    }
    const children = c.root.record.moduleCalls.filter(item => item.parentCallId === parent.id);
    assert.equal(children.length, 2, c.root.record.deliveries.find(d => d.failure)?.failure);
    assert.ok(children.every(child => child.status === 'validating'));
    await review(); await review();
    return [parent, ...children];
  };
  return {c,instanceId,start,review,read,decide,launch};
}

test('parallelRead automatically launches two fresh readers, replaces only a rejected reading and gates the report', async t => {
  const {c, instanceId, start, review, read, decide, launch} = await setup(t);
  await c.reject('Coordinator', 'call_module', {instanceId, objective:'empty', inputs:{material:'  '}}, /nonempty/);
  const [parent, a, b] = await launch();
  assert.ok(!inspectRecovery(c.root).orphanFacts.some(f => f.callId === parent.id));
  assert.notEqual(a.witnessSessionId, b.witnessSessionId);
  assert.equal(a.status, 'running'); assert.equal(b.status,'running');
  const check = child => {
    assert.deepEqual(child.inputs, parent.inputs);
    const delivery = c.root.record.deliveries.find(d => d.sessionId === child.witnessSessionId);
    assert.match(JSON.stringify(delivery.payload), /一座桥/);
    assert.doesNotMatch(JSON.stringify(delivery.payload), /SECRET|ANSWER|REJECTED/);
    const options = c.runtime.members.get(child.witnessSessionId).row.options;
    assert.equal(options.explicitContext, true);
    assert.deepEqual(options.tools.map(t => t.name), ['inspect_assignment','submit_result']);
  };
  check(a); check(b);
  await read(a, 'ANSWER A');
  await c.reject('Supervisor','submit_report', report, /two current/, {instanceId});
  await decide(a, {}, true);
  await read(b, 'REJECTED B');
  const retry = {decision:'reject', reason:'SECRET reason',retry:true};
  await c.reject('Supervisor','accept_output',{callId:a.id,...retry}, /not awaiting/, {instanceId});
  const next = await decide(b,retry,true);
  const replacement = c.root.registry.callRecord(next.retryCallId);
  assert.equal(a.acceptance,'accepted'); assert.equal(b.acceptance,'rejected');
  assert.equal(replacement.instanceId,b.instanceId);
  await review(); check(replacement);
  assert.equal(new Set([a,b,replacement].map(c => c.witnessSessionId)).size,3);
  await read(replacement,'ANSWER B');
  await c.reject('Supervisor','accept_output',{callId:b.id,...retry}, /Not a current/, {instanceId});
  await c.reject('Supervisor','accept_output',{callId:replacement.id,...retry}, /exhausted/, {instanceId});
  await decide(replacement);
  await c.reject('Supervisor','submit_report',{...report, childCallIds:[a.id,b.id]}, /selected/, {instanceId});
  const view = await c.invoke('Coordinator','inspect_call',{callId:parent.id});
  assert.equal(view.parallelRead.ready,true);
  assert.equal(view.parallelRead.branches[1].attempt,2);
  await c.invoke('Supervisor','submit_report', report, {instanceId});
  assert.equal(parent.status,'succeeded'); assert.equal(parent.acceptance,'pending');
  assert.deepEqual(parent.result.attachments.map(r => r.callId), [a.id,replacement.id]);
  assert.doesNotMatch(JSON.stringify(parent.result), /REJECTED/);
  const saved = validateModuleRecord(c.root.store.record);
  saved.moduleCalls.find(call => call.id === parent.id).parallelRead.branches[1].attempts = [b.id];
  assert.throws(() => validateModuleRecord(saved), /parallelRead/);
  await c.invoke('Coordinator','accept_output',{callId:parent.id,decision:'accept'});
  const changed = await start('第二版');
  assert.notEqual(changed.parallelRead.materialHash,parent.parallelRead.materialHash);
  assert.equal(parallelReadView(c.root.record,changed).ready,false);
  assert.equal(c.root.record.moduleCalls.filter(c => c.parentCallId === changed.id).length,2);
});

test('parallelRead final rejection escalates without launching another attempt', async t => {
  const {c,instanceId,review,read,decide,launch} = await setup(t);
  const [parent, a, b] = await launch();
  await read(a,'ok'); await decide(a,{},true);
  await read(b,'unusable');
  const {retryCallId} = await decide(b,{decision:'reject',reason:'unsupported',retry:true},true);
  await review();
  const retry = c.root.registry.callRecord(retryCallId);
  await read(retry,'still unusable');
  const stopped = await decide(retry,{decision:'reject',reason:'unsupported again'},true);
  assert.ok(c.root.record.requests.some(r => r.id === stopped.requestId && r.to === c.root.id && r.status === 'open'));
  assert.equal(parent.parallelRead.stopped,true);
  assert.equal(c.root.record.moduleCalls.length,4);
  assert.equal(c.member('Supervisor',instanceId).busy,false);
  await c.reject('Coordinator','resolve_request',{requestId:stopped.requestId,decision:'approve'}, /Stopped parallel read/);
  await c.invoke('Coordinator','resolve_request',{requestId:stopped.requestId,decision:'cancel'});
  assert.equal(parent.status,'cancelled');
});

test('a second result arriving before the first decision yields cleanly; both current originals are required', async t => {
  const {c,instanceId,read,decide,launch} = await setup(t);
  const [parent,a,b] = await launch();
  await read(a,'first'); await read(b,'second');
  const result = await decide(a,{},true);
  assert.equal(result.handoff,undefined);
  assert.equal(c.member('Supervisor',instanceId).submissionOnly ?? false,false);
  await decide(b);
  const digest = parent.parallelRead.materialHash;
  parent.parallelRead.materialHash = '0'.repeat(64);
  await assert.rejects(c.runtime.report(c.root,c.member('Supervisor',instanceId),report), /two current/);
  parent.parallelRead.materialHash = digest;
  const original = b.result.summary;
  b.result.summary = 'wrong version';
  await assert.rejects(c.runtime.report(c.root,c.member('Supervisor',instanceId),report), /original ledger/);
  b.result.summary = original;
  await c.invoke('Supervisor','submit_report',report,{instanceId});
  assert.equal(parent.status,'succeeded');
  assert.equal(c.root.record.moduleCalls.length,3);
});

test('the same supervisor step can accept both available results without an early terminal handoff', async t => {
  const {c,instanceId,read,decide,launch} = await setup(t);
  const [parent,a,b] = await launch();
  await read(a,'first'); await read(b,'second');
  await decide(a); await decide(b);
  assert.equal(c.member('Supervisor',instanceId).submitted,false);
  await c.invoke('Supervisor','submit_report',report,{instanceId});
  assert.equal(parent.status,'succeeded');
});

test('inspecting and accepting the second reading mid-turn consumes only its queued result', async t => {
  const {c,instanceId,read,decide,launch} = await setup(t);
  const [parent,a,b] = await launch();
  await read(a,'first'); await decide(a);
  await read(b,'second');
  const queued = c.root.record.deliveries.find(d => d.state === 'queued' && d.payload.inputs?.childCallId === b.id);
  assert.ok(queued);
  await c.invoke('Supervisor','inspect_call',{callId:b.id},{instanceId,end:false});
  await decide(b);
  assert.equal(queued.consumedByDecision,b.id);
  assert.equal(queued.state,'acknowledged');
  await c.invoke('Supervisor','submit_report',report,{instanceId});
  assert.equal(parent.status,'succeeded');
});

test('a sibling finishing after acceptance but before turn end wakes the supervisor without handoff retries', async t => {
  const {c,instanceId,read,decide,launch} = await setup(t);
  const [parent,a,b] = await launch();
  await read(a,'first'); await decide(a);
  await read(b,'second'); await c.afterTurn('Supervisor', instanceId);
  assert.equal(c.root.record.retries?.length ?? 0,0);
  await decide(b);
  await c.invoke('Supervisor','submit_report',report,{instanceId});
  assert.equal(parent.status,'succeeded');
});

test('pause and failed retry staging cannot spend the shared budget or replace a selection', async t => {
  const {c,instanceId,read,decide,launch} = await setup(t);
  const [parent,a] = await launch();
  await read(a,'uncertain');
  const retry = {decision:'reject', reason:'missing support',retry:true};
  c.root.record.userPaused = true;
  await assert.rejects(decide(a,retry), /held/);
  c.root.record.userPaused = false;
  const gate = c.runtime.reviewGate;
  c.runtime.reviewGate = () => { throw new Error('injected staging failure'); };
  await assert.rejects(decide(a,retry), /staging failure/);
  c.runtime.reviewGate = gate;
  assert.equal(a.acceptance,'pending');
  assert.equal(parent.composition.calls.left,a.id);
  assert.equal(parent.parallelRead.branches[0].attempts.length,1);
  assert.equal(c.root.record.moduleCalls.length,3);
  assert.equal(c.member('Supervisor',instanceId).busy,true);
  assert.ok((await decide(a,retry,true)).retryCallId);
});

test('a user pause between approved seats holds automatic dispatch until resumed; review rejection cannot skip a reader', async t => {
  const {c,instanceId,start,review} = await setup(t);
  const parent = await start(material);
  await review();
  await c.runtime.setUserPaused(c.root,true);
  await c.invoke('Provisioner','fulfill_provision',{},{instanceId});
  assert.equal(c.root.record.moduleInstances.length,2);
  await c.runtime.setUserPaused(c.root,false);
  await c.runtime.kick(c.root);
  assert.equal(c.root.record.moduleInstances.length,3);
  await c.invoke('Reviewer','submit_review',{verdict:'reject',feedback:'review blocked'},{instanceId});
  assert.equal(c.root.record.moduleCalls.length,1);
  assert.equal(parent.status,'running');
  await c.reject('Supervisor','submit_report',report,/two current/,{instanceId});
  assert.ok(!c.member('Supervisor',instanceId).row.options.tools.some(t => ['call_module','call_children','submit_plan'].includes(t.name)));
});

test('strict graphs reject weaker governance, mixed sources, non-leaf readers and insufficient capacity', async () => {
  const ref = { id:'parallel-read-reader', revision:1, hash:'a'.repeat(64) };
  for (const change of [
    p => { p.limits.reviewMode = 'off'; },
    p => { p.limits.reviewPolicy = 'aggressive'; },
    p => { p.limits.maxActiveChildCalls = 1; },
    p => { p.wiring[1].from = {instance:'left',port:'observation'}; },
    (_,r) => { r.positions.other = {...r.positions.reader}; },
    (_,r) => { r.limits.maxAgents = 1; },
    (_,r) => { r.positions.reader.tools.allow = ['read']; },
    p => { p.interface.inputs.material.default = 'hidden'; },
  ]) {
    const parent = pairSpec(ref), reader = readerSpec();
    change(parent, reader);
    await assert.rejects(compileModule(parent,{resolveModule:()=>reader}),/parallelRead/);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { taskArchivePreview, archiveTask, confirmTask } from '../../src/runtime/task-archive.js';
import { TaskContext } from '../../src/runtime/task-context.js';
function fixture() {
 const nodes = []; let seq = 0;
 const session = { id: 'root', get seq() { return seq; }, surface: { contentGeneration: 1 }, append(type, data, intent) { const event = { seq: seq++, time: 1, type, data, ...intent }; const a=nodes.findIndex(n=>n.seq===intent.surfaceOp.startSeq), b=nodes.findIndex(n=>n.seq===intent.surfaceOp.endSeq); nodes.splice(a,b-a+1,event); this.surface.contentGeneration++; return event; } };
 const record = { moduleCalls: [], deliveries: [], requests: [], queries: [] };
 const context = new TaskContext(record);
 const emit = (type,data) => { const event={seq:seq++,time:1,type,data};nodes.push(event);context.observe(event); };
 emit('turn/start',{turn:1}); emit('user/message',{id:'human',source:{kind:'user'},content:[{type:'text',text:'DELETE_ME'}]}); emit('turn/end',{turn:1});
 const agent = {status:'idle',session,async runMaintenance(fn) { this.maintaining=true;try{return await fn();}finally{this.maintaining=false;}}};
 const root={id:'root',agent,record,context};let saves=0,flushes=0;
 const runtime={root:()=>root,async serial(_id,fn){return fn();},async save(){saves++;},ctx:{agents:{get:()=>agent},get:()=>({async flush(){flushes++;}}),sessionQuery:{async readSurface(){return {events:structuredClone(nodes),capturedThroughSeq:seq-1};}}}};
 return {root,runtime,nodes,context,agent,counts:()=>({saves,flushes})};
}
test('human preview is read only; exact confirmation removes all task context under maintenance and flushes',async()=>{
 const h=fixture(),id=h.context.active()[0].id;
 const preview=await taskArchivePreview(h.runtime,'root',id);
 assert.match(JSON.stringify(h.nodes),/DELETE_ME/);
 const result=await archiveTask(h.runtime,'root',{taskId:id,expectedHash:preview.fingerprint},h.agent);
 assert.equal(result.archived,true);assert.doesNotMatch(JSON.stringify(h.nodes),/DELETE_ME/);assert.deepEqual(h.counts(),{saves:2,flushes:1});
});
test('busy, stale, wrong actor and in-flight work refuse archival without modifying context',async()=>{
 const h=fixture(),id=h.context.active()[0].id,preview=await taskArchivePreview(h.runtime,'root',id);
 await assert.rejects(archiveTask(h.runtime,'root',{taskId:id,expectedHash:preview.fingerprint},{}),/Exact/);
 h.agent.status='running';await assert.rejects(taskArchivePreview(h.runtime,'root',id),/idle/);h.agent.status='idle';
 await assert.rejects(archiveTask(h.runtime,'root',{taskId:id,expectedHash:'0'.repeat(64)},h.agent),/stale/);
 h.context.task(id).callIds.push('call');h.root.record.moduleCalls.push({id:'call',status:'running'});
 await assert.rejects(taskArchivePreview(h.runtime,'root',id),/in-flight/);assert.match(JSON.stringify(h.nodes),/DELETE_ME/);
});

test('human confirmation also reconciles teams that no active task still needs', async()=>{
 const h=fixture(),id=h.context.active()[0].id;
 h.runtime.retireCompletedTaskGroups=async root=>{assert.equal(root,h.root);return {retired:['instance-old']};};
 const preview=await taskArchivePreview(h.runtime,'root',id);
 const result=await archiveTask(h.runtime,'root',{taskId:id,expectedHash:preview.fingerprint},h.agent);
 assert.deepEqual(result.retiredInstances,['instance-old']);
 assert.deepEqual(h.counts(),{saves:3,flushes:1});
});

test('human confirm accepts pending root-owned outputs and archives in one command', async () => {
  const h = fixture(), id = h.context.active()[0].id;
  const call = { id: 'call-confirm', ownerId: 'root', status: 'succeeded', acceptance: 'pending' };
  h.root.record.moduleCalls.push(call);
  h.context.task(id).callIds.push(call.id);
  const accepted = [];
  h.root.registry = {
    callRecord(callId, ownerId) {
      assert.equal(callId, call.id); assert.equal(ownerId, 'root');
      return call;
    },
    accept(callId, ownerId, decision, reason) {
      assert.equal(callId, call.id); assert.equal(ownerId, 'root');
      assert.equal(decision, 'accept'); assert.match(reason, /任务确认/);
      call.acceptance = 'accepted'; accepted.push(callId); return { ...call };
    },
  };
  const preview = await taskArchivePreview(h.runtime, 'root', id);
  const result = await confirmTask(h.runtime, 'root', { taskId: id, expectedHash: preview.fingerprint }, h.agent);
  assert.deepEqual(accepted, [call.id]);
  assert.deepEqual(result.acceptedCallIds, [call.id]);
  assert.equal(call.acceptance, 'accepted');
  assert.equal(result.archived, true);
  assert.doesNotMatch(JSON.stringify(h.nodes), /DELETE_ME/);
  const again = await confirmTask(h.runtime, 'root', { taskId: id, expectedHash: preview.fingerprint }, h.agent);
  assert.equal(again.archived, true);
  assert.deepEqual(again.acceptedCallIds, []);
});

test('confirm refuses stale fingerprints before accepting any output', async () => {
  const h = fixture(), id = h.context.active()[0].id;
  h.root.record.moduleCalls.push({ id: 'call-stale', ownerId: 'root', status: 'succeeded', acceptance: 'pending' });
  h.context.task(id).callIds.push('call-stale');
  let accepted = false;
  h.root.registry = { callRecord: () => ({}), accept: () => { accepted = true; } };
  await assert.rejects(confirmTask(h.runtime, 'root', { taskId: id, expectedHash: '0'.repeat(64) }, h.agent), /stale/);
  assert.equal(accepted, false);
  assert.match(JSON.stringify(h.nodes), /DELETE_ME/);
});

async function confirmationFixture() {
  const h = fixture(), id = h.context.active()[0].id;
  const call = { id: 'call-1', ownerId: 'root', status: 'succeeded', acceptance: 'pending', result: { summary: 'secret result' } };
  h.root.record.moduleCalls.push(call);
  h.context.task(id).callIds.push(call.id);
  h.root.registry = {
    callRecord: () => h.root.record.moduleCalls[0],
    accept() { Object.assign(this.callRecord(), { acceptance: 'accepted', acceptedAt: 1, acceptanceReason: 'human' }); },
  };
  const preview = await taskArchivePreview(h.runtime, 'root', id);
  const confirm = () => confirmTask(h.runtime, 'root', { taskId: id, expectedHash: preview.fingerprint }, h.agent);
  return { ...h, id, call, preview, confirm };
}

test('partial replacement recovers only missing runs after restart', async () => {
  const h = fixture(), id = h.context.active()[0].id;
  h.nodes.push({ seq: 10, type: 'system/message' }, { seq: 11, type: 'assistant/message', data: { message: { content: [] } } });
  h.context.state.turns[0].seqs.push(11);
  const preview = await taskArchivePreview(h.runtime, 'root', id);
  const confirm = () => confirmTask(h.runtime, 'root', { taskId: id, expectedHash: preview.fingerprint }, h.agent);
  const append = h.agent.session.append;
  let writes = 0, durable;
  h.runtime.save = async root => { durable = structuredClone(root.record); };
  h.agent.session.append = function (...args) {
    if (++writes === 2) throw new Error('interrupted append');
    return append.apply(this, args);
  };
  await assert.rejects(confirm(), /interrupted append/);
  h.root.record = structuredClone(durable);
  h.root.context = new TaskContext(h.root.record);
  await confirm();
  assert.equal(writes, 3);
  assert.equal(h.nodes.filter(n => n.type === 'developer/message').length, 2);
  assert.equal(h.nodes.filter(n => n.type === 'system/message').length, 1);
});

test('the token binds call identity and result content without exposing the result', async () => {
  const h = await confirmationFixture();
  assert.doesNotMatch(JSON.stringify(h.preview), /secret result/);
  assert.deepEqual(h.preview.pendingOutputs.map(item => item.callId), ['call-1']);
  h.call.result.summary = 'changed';
  await assert.rejects(h.confirm(), { status: 409 });
  h.call.result.summary = 'secret result';
  h.call.id = 'call-2'; h.context.task(h.id).callIds = ['call-2'];
  await assert.rejects(h.confirm(), { status: 409 });
  h.root.record.moduleCalls.push({ ...h.call, id: 'call-1' }); h.context.task(h.id).callIds.push('call-1');
  await assert.rejects(h.confirm(), { status: 409 });
  assert.equal(h.call.acceptance, 'pending');
  assert.deepEqual(h.counts(), { saves: 0, flushes: 0 });
});

test('intent failure changes no Host context or acceptance; retry persists intent before append', async () => {
  const h = await confirmationFixture();
  const save = h.runtime.save;
  h.runtime.save = async () => { throw new Error('intent failed'); };
  await assert.rejects(h.confirm(), /intent failed/);
  assert.equal(h.call.acceptance, 'pending');
  assert.match(JSON.stringify(h.nodes), /DELETE_ME/);
  assert.equal(h.context.state.archiveOperations.length, 0);
  h.runtime.save = save;
  await h.confirm();
  assert.deepEqual(h.counts(), { saves: 2, flushes: 1 });
});

for (const failure of ['flush', 'commit']) for (const restart of [false, true]) {
  test(`${failure} failure retries without duplicate replacements or false success (restart=${restart})`, async () => {
    const h = await confirmationFixture();
    let durable, flushes = 0, saves = 0;
    h.runtime.save = async root => {
      if (++saves === 2 && failure === 'commit') throw new Error('commit failed');
      durable = structuredClone(root.record);
    };
    h.runtime.ctx.get = () => ({ async flush() {
      assert.equal(durable.taskContext.archiveOperations[0].phase, 'prepared');
      if (++flushes === 1 && failure === 'flush') throw new Error('flush failed');
    } });
    await assert.rejects(h.confirm(), new RegExp(`${failure} failed`));
    assert.equal(h.context.task(h.id).state, 'active');
    assert.equal(h.call.acceptance, 'pending');
    assert.equal(h.call.acceptedAt, undefined);
    assert.doesNotMatch(JSON.stringify(h.nodes), /DELETE_ME/);
    const seq = h.agent.session.seq;
    if (restart) {
      h.root.record = structuredClone(durable);
      h.root.context = new TaskContext(h.root.record);
    }
    const preview = await taskArchivePreview(h.runtime, 'root', h.id);
    assert.equal(preview.recovering, true);
    assert.equal(preview.fingerprint, h.preview.fingerprint);
    assert.deepEqual((await h.confirm()).acceptedCallIds, ['call-1']);
    assert.equal(h.agent.session.seq, seq);
    assert.equal(flushes, 2);
    assert.equal(durable.taskContext.tasks[0].summary.title, 'DELETE_ME');
    assert.equal(durable.taskContext.archiveOperations[0].phase, 'committed');
    assert.equal(durable.moduleCalls[0].acceptance, 'accepted');
    await assert.rejects(confirmTask(h.runtime, 'root', { taskId: h.id, expectedHash: '0'.repeat(64) }, h.agent), { status: 409 });
  });
}

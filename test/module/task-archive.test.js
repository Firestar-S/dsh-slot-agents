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
test('human preview is read only; exact confirmation archives without touching the session surface',async()=>{
 const h=fixture(),id=h.context.active()[0].id;
 const preview=await taskArchivePreview(h.runtime,'root',id);
 assert.match(JSON.stringify(h.nodes),/DELETE_ME/);
 const result=await archiveTask(h.runtime,'root',{taskId:id,expectedHash:preview.fingerprint},h.agent);
 assert.equal(result.archived,true);
 // developer/message is a Host step event; the idle archive only records the
 // intent and the next request commits the replacement with an open turn/step.
 assert.match(JSON.stringify(h.nodes),/DELETE_ME/);
 assert.equal(h.context.task(id).state,'archived');
 assert.equal(h.context.task(id).summary.title,'DELETE_ME');
 assert.deepEqual(h.counts(),{saves:1,flushes:0});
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
 assert.deepEqual(h.counts(),{saves:2,flushes:0});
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
  assert.match(JSON.stringify(h.nodes), /DELETE_ME/);
  assert.equal(h.context.task(id).state, 'archived');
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

test('archived task context is replaced only with the open turn/step of the next request', async () => {
  const h = fixture(), id = h.context.active()[0].id;
  const preview = await taskArchivePreview(h.runtime, 'root', id);
  await confirmTask(h.runtime, 'root', { taskId: id, expectedHash: preview.fingerprint }, h.agent);
  assert.equal(h.nodes.some(node => node.type === 'developer/message'), false);
  const plan = h.context.planArchived(h.agent.session, id, h.nodes);
  assert.equal(plan.runs.length, 1);
  h.context.replaceRuns(h.agent.session, plan, ['replacement-1'], h.nodes, { turn: 2, step: 1 });
  const replacement = h.nodes.find(node => node.type === 'developer/message');
  assert.equal(replacement.data.turn, 2);
  assert.equal(replacement.data.step, 1);
  assert.equal(replacement.data.message.source.kind, 'slot-agents-task-context');
  assert.doesNotMatch(JSON.stringify(h.nodes), /DELETE_ME/);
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

test('archive save failure changes no task state, acceptance, or host context; retry succeeds', async () => {
  const h = await confirmationFixture();
  const save = h.runtime.save;
  h.runtime.save = async () => { throw new Error('commit failed'); };
  await assert.rejects(h.confirm(), /commit failed/);
  assert.equal(h.call.acceptance, 'pending');
  assert.equal(h.context.task(h.id).state, 'active');
  assert.match(JSON.stringify(h.nodes), /DELETE_ME/);
  assert.equal(h.context.state.archiveOperations.length, 0);
  h.runtime.save = save;
  await h.confirm();
  assert.deepEqual(h.counts(), { saves: 1, flushes: 0 });
});

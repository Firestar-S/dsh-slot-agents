import test from 'node:test';
import assert from 'node:assert/strict';
import { TaskContext } from '../../src/runtime/task-context.js';
function fixture() {
  const record = {}, context = new TaskContext(record, { now: () => 1000 });
  const events = [{ seq: 0, type: 'system/message', data: { message: { content: [{ type: 'text', text: 'GLOBAL' }] } } }];
  const session = { seq: 1, surface: { contentGeneration: 1 }, append(type, data, intent) {
    const event = { seq: this.seq++, type, data, ...intent };
    const start = events.findIndex(event => event.seq === intent.surfaceOp.startSeq), end = events.findIndex(event => event.seq === intent.surfaceOp.endSeq);
    events.splice(start, end - start + 1, event); this.surface.contentGeneration++; return event;
  } };
  const emit = (type, data) => { const event = { seq: session.seq++, time: 1000, type, data }; events.push(event); context.observe(event); return event; };
  const turn = (n, text) => { emit('turn/start', { turn: n }); emit('user/message', { id: `user-${n}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }); };
  return { record, context, session, events, emit, turn };
}
test('human archive removes original request, details and final answer without archived summary, retaining audit/system', () => {
  const h = fixture(); h.turn(1, 'PRIVATE_REQUEST');
  const id = h.context.current()[0];
  h.emit('assistant/message', { message: { content: [{ type: 'text', text: 'PRIVATE_RESULT' }] } }); h.emit('turn/end', { turn: 1 });
  const plan = h.context.plan(h.session, id, h.events);
  assert.equal(plan.seqs.length, 2);
  h.context.apply(h.session, plan, h.events, { turn: 2, step: 1 });
  assert.doesNotMatch(JSON.stringify(h.events), /PRIVATE_REQUEST|PRIVATE_RESULT/);
  assert.match(JSON.stringify(h.events), /GLOBAL/);
  assert.equal(h.context.task(id).state, 'archived');
  assert.equal(h.events.filter(event => event.type === 'developer/message').every(event => !event.data.message.content.length), true);
});
test('a direct answer settles a provisional task at turn end without archiving it', () => {
  const h = fixture(); h.turn(1, 'QUERY'); const id = h.context.current()[0];
  h.emit('assistant/message', { message: { content: [{ type: 'text', text: 'ANSWER' }] } });
  h.emit('turn/end', { turn: 1 });
  const task = h.context.task(id);
  assert.equal(task.state, 'active');
  assert.equal(task.provisional, false);
  assert.equal(task.settled, true);
  assert.equal(h.context.active().length, 1);
});

test('reload settles a provisional task whose turn already ended', () => {
  const record = { taskContext: { version: 1,
    tasks: [{ id: 'task-direct', state: 'active', provisional: true, callIds: [], instanceIds: [], createdAt: 1 }],
    turns: [{ id: 1, taskIds: ['task-direct'], seqs: [1], ended: true, endedAt: 2, assistant: true }],
    messages: {}, pending: [] } };
  new TaskContext(record);
  assert.equal(record.taskContext.tasks[0].provisional, false);
  assert.equal(record.taskContext.tasks[0].settled, true);
});

test('finished turn does not automatically archive; follow-up can select active task before dispatch', () => {
  const h = fixture(); h.turn(1, 'A'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  assert.equal(h.context.active().length, 1);
  h.turn(2, 'continue A'); h.context.select(a); h.context.link('call', 'call-2'); h.emit('turn/end', { turn: 2 });
  // The follow-up continues A: nothing was dispatched, so this turn's provisional
  // card is rebound into A instead of surviving as a second leaking card.
  assert.deepEqual(h.context.task(a).callIds, ['call-2']);
  assert.equal(h.context.active().length, 1);
  assert.equal(h.context.current()[0], a);
});
test('an alias alone is not a continuation; explicit continuation binds its unique active task', () => {
  const h = fixture(); h.turn(1, 'BUILD CHECKER'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  h.context.task(a).instanceIds = ['instance-a'];
  h.record.moduleInstances = [{ id: 'instance-a', alias: 'checker-a', status: 'idle' }];
  h.turn(2, '让 checker-a 检查 sum_check2');
  assert.notDeepEqual(h.context.current(), [a]);
  h.context.continueInstance('instance-a');
  assert.deepEqual(h.context.current(), [a]);
  assert.equal(h.context.active().length, 1);
  assert.equal(h.context.state.tasks.length, 1);
});

test('multi-project selection keeps archive provenance, separates dispatch and refuses late additions', () => {
  const h = fixture();
  const [a,b,c] = ['A','B','C'].map((label, i) => {
    h.turn(i+1,label); h.context.link('instance', label); h.emit('turn/end',{}); return h.context.current()[0];
  });
  h.turn(4,'mixed private feedback'); h.context.select(a); h.context.select(b);
  assert.deepEqual(h.context.state.turns.at(-1).taskIds,[a,b]);
  h.context.continueInstance('A'); h.context.link('call','A1'); h.context.markDispatch();
  assert.throws(() => h.context.select(c), /before dispatch/);
  h.context.continueInstance('B'); h.context.link('call','B1');
  assert.deepEqual(h.context.forCall('A1'),[a]); assert.deepEqual(h.context.forCall('B1'),[b]);
  h.emit('turn/end',{});
  h.context.apply(h.session,h.context.plan(h.session,a,h.events),h.events,{turn:5,step:1});
  assert.doesNotMatch(JSON.stringify(h.events),/mixed private feedback/);
  assert.deepEqual(h.context.state.turns.at(-1).taskIds,[b]);
});

test('archived, ambiguous, cancelled and conflicting continuations cannot silently rebind', () => {
  const h = fixture();
  h.turn(1,'A'); const a = h.context.current()[0]; h.context.link('instance','i'); h.emit('turn/end',{});
  h.turn(2,'B'); const b = h.context.current()[0]; h.context.link('instance','i'); h.context.link('instance','ib'); h.emit('turn/end',{});
  h.turn(3,'continue'); const before = h.context.current();
  assert.throws(() => h.context.continueInstance('i'), /Ambiguous/); assert.deepEqual(h.context.current(),before);
  h.context.select(a); assert.throws(() => h.context.continueInstance('ib'), /conflicting/);
  h.context.task(b).state='archived'; assert.throws(() => h.context.select(b),/Archived/);
  h.context.task(a).control={cancelledAt:1}; assert.throws(() => h.context.continueInstance('i'), /Cancelled/);
});

test('review excerpts are bounded Host user text only, never mixed, relayed, archived or persisted in the routing index', () => {
  const h=fixture(); const ctx = new TaskContext(h.record, { events: () => h.events });
  h.turn(1,'first'); const a=ctx.current()[0]; ctx.link('call','call'); h.emit('turn/end',{});
  for (let n=2;n<5;n++) { h.turn(n,'PRIVATE'+n+'🌟'.repeat(500)); ctx.select(a); h.emit('turn/end',{}); }
  h.turn(5,'MIXED'); const b=ctx.current()[0]; ctx.state.turns.at(-1).taskIds.push(a); h.emit('turn/end',{});
  ctx.message('reply',[a]); h.emit('turn/start',{turn:6});
  h.emit('user/message',{id:'reply', role:'user',source:{kind:'agent-message'},content:[{type:'text',text:'RELAY'}]});
  const data=ctx.feedbackForCall('call');
  assert.deepEqual(data.map(x=>x.messageId),['user-2','user-3','user-4']);
  assert.ok(data.every(x=>x.taskId===a && [...x.excerpt].length===360 && x.truncated));
  assert.doesNotMatch(JSON.stringify(h.record),/PRIVATE|MIXED|RELAY/);
  ctx.task(a).state='archived'; assert.deepEqual(ctx.feedbackForCall('call'),[]);
  ctx.task(b).callIds=['call']; assert.deepEqual(ctx.feedbackForCall('call'),[]);
});

test('a message naming no active instance stays a new provisional task', () => {
  const h = fixture(); h.turn(1, 'BUILD CHECKER'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  h.context.task(a).instanceIds = ['instance-a'];
  h.record.moduleInstances = [{ id: 'instance-a', alias: 'checker-a', status: 'idle' }];
  h.turn(2, '现在几点？');
  assert.notDeepEqual(h.context.current(), [a]);
  assert.equal(h.context.active().length, 2);
});

test('paused tasks stay selectable for context; cancelled tasks cannot be selected', () => {
  const h = fixture(); h.turn(1, 'A'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  h.context.task(a).control = { pausedAt: 5 };
  assert.equal(h.context.active()[0].paused, true); assert.equal(h.context.active()[0].cancelled, false);
  h.turn(2, 'continue A'); assert.equal(h.context.select(a).taskId, a);
  h.emit('turn/end', { turn: 2 });
  h.context.task(a).control.cancelledAt = 6;
  assert.equal(h.context.active()[0].cancelled, true);
  h.turn(3, 'continue again');
  assert.throws(() => h.context.select(a), /Cancelled tasks cannot be continued/);
});

test('mixed task turn reconstructs only OTHER active routing task, later archive removes replacement too', () => {
  const h = fixture(); h.turn(1, 'ARCHIVE_A_SECRET'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  h.turn(2, 'KEEP_B'); const b = h.context.current()[0]; h.context.state.turns.at(-1).taskIds.push(a);
  h.emit('developer/message', { message: { source: { kind: 'acceptance-fixture' }, content: [{ type: 'text', text: 'KEEP_B_DETAIL' }] } });
  h.emit('turn/end', { turn: 2 });
  h.context.apply(h.session, h.context.plan(h.session, a, h.events), h.events, { turn: 3, step: 1 });
  assert.doesNotMatch(JSON.stringify(h.events), /ARCHIVE_A_SECRET|KEEP_B_DETAIL/);
  // Only B's opaque routing card remains; it carries no task business text.
  const rebuilt = JSON.stringify(h.events); assert.match(rebuilt, /Active routing tasks/); assert.doesNotMatch(rebuilt, /KEEP_B/);
  h.context.apply(h.session, h.context.plan(h.session, b, h.events), h.events, { turn: 4, step: 1 });
  assert.doesNotMatch(JSON.stringify(h.events), /KEEP_B/);
});
test('archived task context commits only with an open Host turn and step, keeping another active task card', () => {
  const h = fixture(); h.turn(1, 'ARCHIVE_A'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  h.turn(2, 'KEEP_B'); const b = h.context.current()[0]; h.context.state.turns.at(-1).taskIds.push(a);
  h.emit('turn/end', { turn: 2 });
  h.context.task(a).state = 'archived'; h.context.task(a).archivedAt = 1000;
  const plan = h.context.planArchived(h.session, a, h.events);
  assert.equal(plan.seqs.length, 2);
  // A missing position must fail before any session event is appended.
  assert.throws(() => h.context.replaceRuns(h.session, plan, plan.runs.map((_, index) => `replace-${index}`), h.events),
    /open Host turn and step/);
  h.context.replaceRuns(h.session, plan, plan.runs.map((_, index) => `replace-${index}`), h.events, { turn: 3, step: 1 });
  const replacement = h.events.find(event => event.type === 'developer/message');
  assert.equal(replacement.data.turn, 3); assert.equal(replacement.data.step, 1);
  assert.doesNotMatch(JSON.stringify(h.events), /ARCHIVE_A|KEEP_B/);
  assert.match(JSON.stringify(h.events), /Active routing tasks/);
  // Archiving B later removes its routing card. A replacement card owned by an
  // active task is not itself claimed by A's archived ownership.
  h.context.task(b).state = 'archived'; h.context.task(b).archivedAt = 1001;
  const next = h.context.planArchived(h.session, b, h.events);
  assert.equal(next.seqs.length, 1);
  h.context.replaceRuns(h.session, next, ['replace-b'], h.events, { turn: 4, step: 1 });
  assert.doesNotMatch(JSON.stringify(h.events), /Active routing tasks|KEEP_B/);
});
test('stale preview and open turn refuse destructive mutation', () => {
  const h = fixture(); h.turn(1, 'A'); const a = h.context.current()[0];
  assert.throws(() => h.context.plan(h.session, a, h.events), /finish/); h.emit('turn/end', { turn: 1 });
  const plan = h.context.plan(h.session, a, h.events); h.session.surface.contentGeneration++;
  assert.throws(() => h.context.apply(h.session, plan, h.events, { turn: 2, step: 1 }), /changed/);
});

test('two-stage mixed archive after a crash recovers through the previous replacement chain', () => {
  const h = fixture();
  h.turn(1, 'SECRET_A'); const a = h.context.current()[0]; h.emit('turn/end', { turn: 1 });
  h.turn(2, 'SECRET_B'); const b = h.context.current()[0];
  h.context.state.turns.at(-1).taskIds.push(a);
  h.emit('developer/message', { message: { source: { kind: 'acceptance-fixture' }, content: [{ type: 'text', text: 'DETAIL_B' }] } });
  h.emit('turn/end', { turn: 2 });
  // Stage 1 replaces the mixed run with a card for B, citing the full ancestry.
  h.context.apply(h.session, h.context.plan(h.session, a, h.events), h.events, { turn: 3, step: 1 });
  assert.doesNotMatch(JSON.stringify(h.events), /SECRET_A/);
  const citation = h.events.find(event => event.type === 'developer/message' && event.data?.message?.content?.length);
  assert.ok(citation.sourceEventSeqs.length >= 2, 'replacement cites the whole provenance root set');
  // Crash: the metadata save of stage 1 never persisted; restore from the
  // durable pre-crash index while the surface keeps only the replacement node.
  const persisting = h.context;
  const crash = structuredClone(h.record);
  // The pending operation receipt lives only on the in-memory object until save;
  // simulate that save never happening by restoring the durable copy instead.
  delete crash.taskContext;
  const durable = structuredClone(h.record);
  durable.taskContext = crash.taskContext ?? structuredClone(persisting.state);
  durable.taskContext.tasks = durable.taskContext.tasks.map(task => task.id === a ? { ...task, state: 'active', archivedAt: undefined } : task);
  durable.taskContext.turns = durable.taskContext.turns.filter(turn => !String(turn.id).startsWith('replacement-'));
  const restored = new TaskContext(durable);
  assert.equal(restored.task(a).state, 'active');
  assert.doesNotMatch(JSON.stringify(h.events), /DETAIL_B/);
  restored.apply(h.session, restored.plan(h.session, b, h.events), h.events, { turn: 4, step: 1 });
  assert.doesNotMatch(JSON.stringify(h.events), /DETAIL_B|SECRET_B|SECRET_A/);
});

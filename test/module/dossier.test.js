import test from 'node:test';
import assert from 'node:assert/strict';
import { tempWorkspace } from '../support/temp.js';
import { readTaskDossier, formatTaskDossierMarkdown } from '../../src/dashboard/dossier-service.js';
import { ModuleStore } from '../../src/runtime/module-store.js';
import { ModuleInstances } from '../../src/runtime/module-instances.js';
import { NativeLedger } from '../../src/runtime/native-ledger.js';
import { TaskContext } from '../../src/runtime/task-context.js';
import { createSupervisedModuleSpec } from '../../src/module/spec.js';

const history = [{ revision: 1, hash: 'digest', active: true, signed: true, signers: ['reviewer'], token: 'HIDDEN' }];
function fixture() {
  const result = { status: 'succeeded', outputs: { answer: '<script>run()</script>', nested: { token: 'HIDDEN', apiKey: 'HIDDEN', text: 'business' } },
    evidence: [{ text: 'verified', secret: 'HIDDEN' }], artifacts: [{ path: '/not-read/report.md' }], summary: 'done' };
  const calls = [
    { id: 'call', instanceId: 'instance', ownerId: 'root', parentCallId: null, taskId: 'input', objective: 'Deliver', inputs: { question: 'What?', config: { password: 'HIDDEN' } },
      constraints: ['read only'], acceptanceCriteria: ['works'], outputContract: { answer: { type: 'string' } }, moduleRef: { id: 'team', revision: 1, hash: 'digest' },
      contractHash: 'contract', status: 'succeeded', acceptance: 'accepted', acceptanceReason: 'verified', acceptedAt: 4, createdAt: 1, updatedAt: 3, finishedAt: 3,
      result, work: { taskId: 'work-2', hireId: 'hire', position: 'worker' }, config: 'HIDDEN' },
    { id: 'child', instanceId: 'child-instance', ownerId: 'supervisor', parentCallId: 'call', objective: 'Nested', taskId: 'child-task', status: 'succeeded' },
    { id: 'other', instanceId: 'instance', objective: 'UNRELATED', parentCallId: null },
  ];
  const makeTask = (id, context) => ({ id, ownerId: 'supervisor', revision: 1, hash: 'digest', status: 'completed', definition: {
    target: { role: 'Agent' }, objective: id, context: { ...context, steps: [{ action: 'inspect', secret: 'HIDDEN' }], executionTools: ['read'], config: 'HIDDEN' },
    constraints: ['no writes'], acceptance: ['correct'] }, result, dispatch: { agentId: 'worker', dispatchedAt: 2, token: 'HIDDEN' },
    signatures: [{ rootId: 'root', taskId: id, revision: 1, hash: 'digest', signerId: 'reviewer', signature: 'HIDDEN' }] });
  const active = [makeTask('input', { callId: 'call' }), makeTask('work-2', { callId: 'call', instanceId: 'instance' }),
    makeTask('hire', { callId: 'call' }), makeTask('child-task', { callId: 'child' }), makeTask('unrelated', { callId: 'other', instanceId: 'instance' }),
    makeTask('ambiguous-instance', { instanceId: 'instance' }), makeTask('instance-only', { instanceId: 'child-instance' })];
  const archived = [makeTask('work-1', { callId: 'call', instanceId: 'instance' })];
  const record = { moduleCalls: calls, taskContext: { tasks: [{ id: 'group', state: 'archived', createdAt: 1, archivedAt: 5, callIds: ['call'], instanceIds: ['instance', 'child-instance'] }] },
    interactions: [{ header: { callId: 'call', rootId: 'root', kind: 'result', interactionId: 'interaction', createdAt: 3, token: 'HIDDEN' }, payload: result },
      { header: { callId: 'other' }, payload: { summary: 'UNRELATED' } }, { header: { callId: 'call', rootId: 'foreign' }, payload: { summary: 'FOREIGN' } }],
    deliveries: [{ id: 'delivery', callId: 'call', state: 'sent', assignment: { callId: 'call', token: 'HIDDEN', signature: 'HIDDEN' }, envelope: { secret: 'HIDDEN' } },
      { id: 'conflicting', callId: 'call', assignment: { callId: 'other' }, state: 'UNRELATED' }],
    requests: [{ id: 'request', assignment: { callId: 'call', token: 'HIDDEN' }, reason: 'clarify', details: { secret: 'HIDDEN' } }, { reason: 'UNRELATED' }] };
  const root = { id: 'root', record, context: { state: record.taskContext },
    registry: { record, callRecord(id) { const call = calls.find(call => call.id === id); if (!call) throw Error('missing'); return call; } },
    ledger: { rootId: 'root', listTasks: () => active, listArchived: () => archived, history: async () => history },
    save() { throw Error('MUTATION'); }, restore() { throw Error('MUTATION'); }, history: { search() { throw Error('ROOT SCAN'); } } };
  return { root, active, archived };
}
function freeze(value) { if (value && typeof value === 'object' && !Object.isFrozen(value)) { Object.freeze(value); Object.values(value).forEach(freeze); } return value; }

test('three-layer human dossier includes complete business call fields and all work rounds without mutation or root leakage', async () => {
  const { root, active, archived } = fixture();
  const before = JSON.stringify({ record: root.record, active, archived });
  freeze(root.record); freeze(active); freeze(archived);
  const dossier = await readTaskDossier(root, { taskId: 'group' });
  assert.deepEqual(dossier.identity, { rootId: 'root', taskId: 'group', callId: null });
  assert.deepEqual(dossier.calls.map(call => call.id), ['call', 'child']);
  assert.deepEqual(new Set(dossier.ledgerTasks.map(task => task.id)), new Set(['input', 'work-1', 'work-2', 'hire', 'child-task', 'instance-only']));
  const call = dossier.calls[0];
  assert.equal(call.result.summary, 'done'); assert.equal(call.acceptance, 'accepted'); assert.equal(call.acceptedAt, 4);
  assert.equal(call.moduleRef.hash, 'digest'); assert.equal(call.contractHash, 'contract'); assert.equal(call.finishedAt, 3);
  assert.deepEqual(call.result.artifacts, [{ path: '/not-read/report.md' }]);
  const round = dossier.ledgerTasks.find(task => task.id === 'work-1');
  assert.deepEqual(round.definition.context.executionTools, ['read']); assert.equal(round.history[0].signed, true);
  assert.equal(round.signatures[0].signerId, 'reviewer'); assert.equal(round.dispatch.agentId, 'worker');
  assert.equal(dossier.records.interactions[0].header.interactionId, 'interaction');
  assert.equal(dossier.records.deliveries.length, 1); assert.equal(dossier.records.requests.length, 1);
  assert.doesNotMatch(JSON.stringify(dossier), /HIDDEN|UNRELATED|FOREIGN|ambiguous-instance/);
  assert.equal(dossier.coverage.incomplete, true); assert.equal(dossier.coverage.businessRecordsComplete, false);
  assert.ok(dossier.errors.some(error => error.code === 'AMBIGUOUS_INSTANCE_MEMBERSHIP'));
  assert.ok(dossier.errors.some(error => error.code === 'TRIGGER_REPLY_NOT_CONNECTED'));
  assert.equal(dossier.artifacts.backedUp, false);
  dossier.calls[0].result.outputs.answer = 'changed'; round.definition.context.steps.push('changed');
  assert.equal(JSON.stringify({ record: root.record, active, archived }), before);
});

test('unknown, cross-root, mismatched group/call and ledger task IDs are not authorization', async () => {
  const { root } = fixture();
  for (const selector of [{}, { taskId: 'work-2' }, { taskId: 'foreign' }, { callId: 'foreign' }, { taskId: 'group', callId: 'other' }, { taskId: '' }])
    await assert.rejects(readTaskDossier(root, selector), { code: 'DOSSIER_NOT_FOUND' });
  root.ledger.rootId = 'foreign';
  await assert.rejects(readTaskDossier(root, { callId: 'call' }), { code: 'DOSSIER_NOT_FOUND' });
});

test('call selector narrows to nested call and never includes sibling or parent records', async () => {
  const { root } = fixture();
  const dossier = await readTaskDossier(root, { taskId: 'group', callId: 'child' }, { includeRecords: false });
  assert.deepEqual(dossier.calls.map(call => call.id), ['child']); assert.deepEqual(dossier.records, {});
  assert.deepEqual(dossier.ledgerTasks.map(task => task.id).sort(), ['child-task']);
});

test('missing history/archive/ledger capabilities produce explicit incomplete coverage, not invented records', async () => {
  const { root } = fixture();
  root.ledger.history = async id => { if (id === 'input') return []; throw Error('secret=HIDDEN'); };
  delete root.ledger.listArchived;
  const dossier = await readTaskDossier(root, { callId: 'call' });
  assert.equal(dossier.capabilities.archivedTasks, false); assert.equal(dossier.coverage.businessRecordsComplete, false);
  assert.ok(dossier.errors.some(error => error.code === 'MISSING_HISTORY')); assert.ok(dossier.errors.some(error => error.code === 'READ_FAILED'));
  assert.ok(dossier.ledgerTasks.every(task => task.history === null)); assert.doesNotMatch(JSON.stringify(dossier), /HIDDEN/);
  delete root.ledger;
  const missing = await readTaskDossier(root, { callId: 'call' });
  assert.equal(missing.capabilities.ledger, false); assert.deepEqual(missing.ledgerTasks, []);
  assert.ok(missing.errors.some(error => error.code === 'MISSING_LINKED_TASK'));
  // Only a human task context and an active-only ledger is also a valid root.
  delete root.registry; root.ledger = { listTasks: () => [] };
  const only = await readTaskDossier(root, { taskId: 'group' });
  assert.deepEqual(only.calls, []); assert.equal(only.capabilities.taskHistory, false);
});

test('task-group instance links retain provisioning rounds before any call exists', async () => {
  const { root, active } = fixture();
  root.context.state.tasks.push({ id: 'provisioning-group', state: 'active', callIds: [], instanceIds: ['new-instance'] });
  active.push({ id: 'provisioning', definition: { objective: 'Provision', context: { instanceId: 'new-instance', operation: 'instantiate' } }, status: 'approved' });
  const dossier = await readTaskDossier(root, { taskId: 'provisioning-group' });
  assert.deepEqual(dossier.calls, []); assert.deepEqual(dossier.ledgerTasks.map(task => task.id), ['provisioning']);
});

test('archive-only and failing list capabilities are detected without active-task assumptions', async () => {
  const { root, active, archived } = fixture();
  root.ledger = { rootId: 'root', listArchived: async () => [...archived, ...active].map(view => ({ rootId: 'root', view })), history: async () => history };
  const dossier = await readTaskDossier(root, { callId: 'call' });
  assert.equal(dossier.capabilities.activeTasks, false); assert.equal(dossier.capabilities.archivedTasks, true);
  assert.ok(dossier.ledgerTasks.some(task => task.id === 'work-1'));
  root.ledger.listTasks = async () => { throw Error('HIDDEN'); };
  root.ledger.listArchived = async () => null;
  const failed = await readTaskDossier(root, { callId: 'call' });
  assert.deepEqual(failed.ledgerTasks, []);
  assert.ok(failed.errors.some(error => error.source === 'ledger.active' && error.code === 'READ_FAILED'));
  assert.ok(failed.errors.some(error => error.source === 'ledger.archive' && error.code === 'INVALID_RESPONSE'));
});

test('Markdown export is deterministic pure text with indented untrusted business JSON', async () => {
  const dossier = await readTaskDossier(fixture().root, { callId: 'call' });
  const before = JSON.stringify(dossier); freeze(dossier);
  const markdown = formatTaskDossierMarkdown(dossier);
  assert.equal(markdown, formatTaskDossierMarkdown(dossier)); assert.equal(JSON.stringify(dossier), before);
  assert.match(markdown, /Artifacts are references, not backups/); assert.match(markdown, /\n    .*<script>run\(\)<\/script>/);
  assert.doesNotMatch(markdown, /^<script>|^```|^!\[/m); assert.doesNotMatch(markdown, /HIDDEN/);
  assert.match(markdown, /"signatures"/); assert.match(markdown, /"signerId": "reviewer"/);
});

test('shared instance membership cannot assign another task-group provisioning to a call', async () => {
  const { root, active } = fixture();
  root.context.state.tasks.push({ id: 'creator', callIds: [], instanceIds: ['child-instance'] });
  const seen = [];
  root.ledger = new Proxy(root.ledger, { get(target, key) {
    if (['listTasks', 'listArchived', 'history'].includes(key)) return (...args) => { seen.push([key, ...args]); return target[key](...args); };
    if (key === 'rootId') return target[key];
    throw Error(`Unexpected ledger operation: ${String(key)}`);
  } });
  const byGroup = await readTaskDossier(root, { taskId: 'group' });
  assert.ok(!byGroup.ledgerTasks.some(task => task.id === 'instance-only'));
  assert.ok(byGroup.errors.some(error => error.code === 'AMBIGUOUS_INSTANCE_MEMBERSHIP' && error.id === 'child-instance'));
  const byCall = await readTaskDossier(root, { callId: 'child' });
  assert.deepEqual(byCall.ledgerTasks.map(task => task.id), ['child-task']);
  assert.ok(!seen.some(([method, task]) => method === 'history' && task === 'instance-only'));
  // An explicit work assignment is sufficient evidence even without a context.callId.
  root.record.moduleCalls.find(call => call.id === 'child').assignments = [{ id: 'instance-only', operation: 'work', taskId: 'instance-only', status: 'accepted' }];
  const explicit = await readTaskDossier(root, { callId: 'child' });
  assert.ok(explicit.ledgerTasks.some(task => task.id === 'instance-only'));
  assert.equal(active.find(task => task.id === 'instance-only').definition.context.callId, undefined);
});

class Anchor {
  values = new Map();
  async read(id) { return structuredClone(this.values.get(id) ?? null); }
  async write(id, value) { this.values.set(id, structuredClone(value)); }
  async key() { return 'a'.repeat(64); }
}
test('real ModuleStore, TaskContext, registry and native ledger remain unchanged by reads', async t => {
  const workspace = await tempWorkspace('task-dossier-');
  const store = await ModuleStore.initialize({ workspace, rootId: 'root', key: 'a'.repeat(64), anchor: new Anchor(), module: createSupervisedModuleSpec() });
  t.after(() => store.close());
  const ledger = new NativeLedger(store.record);
  await ledger.registerActor({ id: 'root', role: 'Coordinator' });
  const registry = new ModuleInstances(store.record), context = new TaskContext(store.record);
  const instance = registry.instantiate({ ownerId: 'root', alias: 'team', module: createSupervisedModuleSpec() });
  const call = registry.beginCall(instance.id, 'root', { objective: 'Read retained work' });
  context.observe({ seq: 1, time: 1, type: 'turn/start', data: { turn: 1 } });
  context.observe({ seq: 2, time: 2, type: 'user/message', data: { id: 'message', source: { kind: 'user' } } });
  context.link('call', call.id);
  const definition = { target: { role: 'Supervisor' }, objective: 'Read', context: { callId: call.id, instanceId: instance.id }, constraints: [], acceptance: [] };
  await ledger.createTask('root', { id: 'input', definition }); registry.bindTask(call.id, 'input');
  await ledger.createTask('root', { id: 'earlier-round', definition });
  await ledger.cancelTask('earlier-round', { reason: 'retained' }); await ledger.archiveTask('earlier-round');
  const root = { id: 'root', record: store.record, registry, context, ledger };
  const before = JSON.stringify({ record: store.record, manifest: store.store.root(), active: ledger.listTasks(), archived: ledger.listArchived() });
  const dossier = await readTaskDossier(root, { taskId: context.state.tasks[0].id });
  assert.equal(dossier.ledgerTasks.length, 2); assert.ok(dossier.ledgerTasks.every(task => task.history.length === 1));
  assert.equal(dossier.ledgerTasks.find(task => task.id === 'earlier-round').finalStatus, 'cancelled');
  assert.equal(JSON.stringify({ record: store.record, manifest: store.store.root(), active: ledger.listTasks(), archived: ledger.listArchived() }), before);

  // A created an instance, B later reused it for its only call. Even though
  // there are no competing calls, A's provisioning is not B's work round.
  context.state.tasks[0].instanceIds.push(instance.id);
  const creator = { id: 'creator-group', state: 'active', callIds: [], instanceIds: [instance.id] };
  context.state.tasks.push(creator);
  await ledger.createTask('root', { id: 'creator-provisioning', definition: { ...definition,
    objective: 'A-only provisioning', context: { instanceId: instance.id, operation: 'instantiate' } } });
  const snapshot = JSON.stringify({ record: store.record, manifest: store.store.root() });
  for (const ledgerView of [ledger]) {
    root.ledger = ledgerView;
    const byCall = await readTaskDossier(root, { callId: call.id });
    assert.ok(!byCall.ledgerTasks.some(task => task.id === 'creator-provisioning'));
    const byGroup = await readTaskDossier(root, { taskId: context.state.tasks[0].id });
    assert.ok(!byGroup.ledgerTasks.some(task => task.id === 'creator-provisioning'));
    assert.ok(byGroup.errors.some(error => error.code === 'AMBIGUOUS_INSTANCE_MEMBERSHIP'));
    const byCreator = await readTaskDossier(root, { taskId: creator.id });
    assert.deepEqual(byCreator.ledgerTasks, []);
    assert.equal(byCreator.coverage.businessRecordsComplete, false);
  }
  assert.equal(JSON.stringify({ record: store.record, manifest: store.store.root() }), snapshot);
});

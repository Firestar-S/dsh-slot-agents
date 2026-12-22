import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeResultRefs, resolveResultRefs } from '../../src/runtime/result-reference.js';
import { dispatchTool } from '../../src/runtime/tool-registry.js';
import { NativeLedger } from '../../src/runtime/native-ledger.js';
import { sha256 } from '../../src/store/canonical.js';

const entry = { callId: 'leaf' }, work = { callId: 'team', taskId: 'work' };
const result = text => ({ status: 'succeeded', outputs: { answer: { kind: 'inline', value: { text } } },
  summary: 'Short summary', evidence: [{ excerpt: text }], artifacts: [] });

function fixture() {
  const record = { rootId: 'owner' }, ledger = new NativeLedger(record);
  const call = (id, text) => ({ id, ownerId: 'owner', instanceId: `instance-${id}`, taskId: `task-${id}`,
    status: 'succeeded', acceptance: 'accepted', contractHash: `contract-${id}`, result: result(text), assignments: [] });
  const leaf = call('leaf', 'Original leaf'), team = call('team', 'Supervisor rewrite');
  leaf.witnessSessionId = 'agent';
  team.assignments.push({ taskId: 'work', operation: 'work', status: 'accepted', resultAccepted: true,
    workerId: 'worker', witnessSessionId: 'worker' });
  const task = (parent, agentId, role, id = parent.taskId) => ({ id, ownerId: id === 'work' ? 'supervisor' : 'owner',
    status: 'completed', signatures: [], versions: [], revision: 1, hash: 'a'.repeat(64), dispatch: { agentId },
    definition: { target: { role }, context: { callId: parent.id, instanceId: parent.instanceId, contractHash: parent.contractHash,
      ...(id === 'work' ? { operation: 'execute' } : {}) } }, result: id === 'work' ? result('Worker original') : structuredClone(parent.result) });
  const tasks = record.ledger.tasks;
  tasks[leaf.taskId] = task(leaf, 'agent', 'Agent');
  tasks[team.taskId] = task(team, 'supervisor', 'Supervisor');
  tasks.work = task(team, 'worker', 'Agent', 'work');
  const registry = { callRecord(id, owner) {
    const value = [leaf, team].find(item => item.id === id);
    if (!value || (owner !== undefined && value.ownerId !== owner)) throw new Error('Call ownership mismatch');
    return value;
  } };
  const root = { record, ledger, registry };
  const inspect = (ref, ownerId = 'owner') => dispatchTool({ ownerId, descendantOfRoot: () => true }, root,
    { role: 'Coordinator' }, 'inspect_call', { callId: ref.callId });
  return { root, leaf, team, tasks, inspect };
}

test('inspect_call advertises same-owner pins for exact Agent results, not projected or supervised reports', async () => {
  const { root, inspect, tasks, team } = fixture();
  const pins = [...(await inspect(entry)).resultRefs, ...(await inspect(work)).resultRefs];
  assert.deepEqual(pins, [{ ...entry, resultHash: sha256(tasks['task-leaf'].result) }, { ...work, resultHash: sha256(tasks.work.result) }]);
  assert.equal((await inspect(work, 'other')).resultRefs, undefined);
  const resolved = resolveResultRefs(root, 'owner', pins);
  assert.deepEqual(resolved[0].result, result('Original leaf'));
  assert.deepEqual(resolved[1].result, result('Worker original'));
  assert.notDeepEqual(resolved[1].result, team.result);
  resolved[1].result.evidence.length = 0;
  assert.deepEqual(resolveResultRefs(root, 'owner', [work])[0].result, result('Worker original'));
  assert.throws(() => resolveResultRefs(root, 'owner', [{ callId: 'team' }]), /work taskId/);
  tasks.work.result.evidence.length = 0;
  assert.throws(() => resolveResultRefs(root, 'owner', pins), /resultHash mismatch/);
});

test('references reject foreign owners, mismatched identities and stale or missing originals', async () => {
  const { root, leaf, tasks, inspect } = fixture();
  for (const owner of [undefined, '', 'other']) assert.throws(() => resolveResultRefs(root, owner, [entry]));
  assert.throws(() => resolveResultRefs(root, 'owner', [{ ...entry, taskId: 'work' }]), /accepted work/);
  leaf.result.summary = 'edited';
  assert.throws(() => resolveResultRefs(root, 'owner', [entry]), /ledger/);
  delete tasks.work;
  assert.equal((await inspect(work)).resultRefs, undefined);
  assert.throws(() => resolveResultRefs(root, 'owner', [work]), /Unknown task/);
});

test('invalid call, assignment, dispatch and task state cannot unlock a result', () => {
  for (const change of [
    f => { f.team.status = 'cancelled'; }, f => { f.team.acceptance = 'pending'; },
    f => { f.team.assignments[0].status = 'superseded'; }, f => { f.team.assignments[0].resultAccepted = false; },
    f => { f.team.assignments[0].operation = 'hire'; }, f => { f.tasks.work.dispatch.agentId = 'other'; },
    f => { f.tasks.work.definition.context.callId = 'leaf'; }, f => { f.tasks.work.definition.context.contractHash = 'old'; },
    f => { f.tasks.work.status = 'running'; }, f => { f.tasks.work.result.status = 'blocked'; },
  ]) {
    const f = fixture(); change(f);
    assert.throws(() => resolveResultRefs(f.root, 'owner', [entry, work]));
  }
});

test('only nonempty, bounded, unique reference lists; persisted references require pins', () => {
  for (const refs of [null, [], Array(1), [null], [{}], [entry, entry], [{ ...work, taskId: '' }],
    [{ ...entry, resultHash: 'xyz' }], [{ ...work, result: {} }], Array.from({ length: 17 }, (_, i) => ({ callId: String(i) }))]) {
    assert.throws(() => normalizeResultRefs(refs));
  }
  assert.throws(() => normalizeResultRefs([entry], { requireHash: true }), /resultHash/);
  const pinned = [{ ...entry, resultHash: 'a'.repeat(64) }];
  assert.deepEqual(normalizeResultRefs(pinned, { requireHash: true }), pinned);
});

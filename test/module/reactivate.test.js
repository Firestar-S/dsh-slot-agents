import test from 'node:test';
import assert from 'node:assert/strict';
import { conversation } from '../support/conversation.js';

const exact = entry => ({ id: entry.id, revision: entry.revision, hash: entry.hash });

async function retiredTeam(c, alias) {
  const entry = await c.library.latest('modules', 'supervised-team');
  const created = await c.invoke('Coordinator', 'instantiate_module', { module: exact(entry), alias });
  await c.invoke('Provisioner', 'fulfill_provision');
  const instanceId = created.instanceId;
  const sessions = c.runtime.instanceSessions(c.root, instanceId).map(member => member.id);
  await c.invoke('Coordinator', 'dispose_instance', { instanceId });
  assert.equal(c.root.registry.instance(instanceId).status, 'retired');
  return { instanceId, sessions };
}

function activateTask(c, instanceId) {
  c.root.context.state.tasks.push({ id: 'task-group-continue', state: 'active', provisional: false, createdAt: 1, callIds: [], instanceIds: [instanceId] });
  c.root.context.state.turns.push({ id: 999, taskIds: ['task-group-continue'], seqs: [], ended: false });
}

test('reactivation resumes the exact retired subtree and accepts a new call', async t => {
  const c = await conversation(t);
  const { instanceId, sessions } = await retiredTeam(c, 'resume-old');
  assert.deepEqual(c.root.registry.instance(instanceId).retiredSessions.map(session => session.id).sort(), [...sessions].sort());
  for (const id of sessions) assert.equal(c.runtime.members.has(id), false, 'retired session is disposed');
  activateTask(c, instanceId);
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue the task' });
  assert.equal(resumed.status, 'idle');
  assert.equal(c.root.registry.instance(instanceId).status, 'idle');
  assert.equal(c.root.registry.instance(instanceId).retirementHistory.length, 1);
  for (const id of sessions) assert.equal(c.runtime.members.has(id), true, 'exact session identity resumed');
  const call = await c.invoke('Coordinator', 'call_module', { instanceId, objective: 'Continue the archived task' });
  assert.ok(call.callId);
  assert.equal(c.root.registry.instance(instanceId).status, 'busy');
});

test('reactivation restores instance-bound Agent package tools', async t => {
  const c = await conversation(t);
  const module = await c.library.latest('modules', 'validate-with-loaded-skill');
  const skill = await c.library.latest('skills', 'sum-check');
  const created = await c.invoke('Coordinator', 'instantiate_module', {
    module: exact(module), alias: 'skill-resume', bindings: { validationSkill: exact(skill) },
  });
  await c.invoke('Provisioner', 'fulfill_provision');
  const instanceId = created.instanceId;
  const agent = c.member('Agent', instanceId);
  const toolName = agent.packageTools.find(item => item.name.includes('__check__'))?.name;
  assert.match(toolName, /__check__/);
  assert.ok(agent.row.options.tools.some(item => item.name === toolName), 'skill tool is mounted before retirement');
  await c.invoke('Coordinator', 'dispose_instance', { instanceId });
  assert.equal(c.runtime.members.has(agent.id), false, 'retirement disposes the Agent session');
  activateTask(c, instanceId);
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue the task' });
  assert.equal(resumed.status, 'idle');
  const restored = c.runtime.members.get(agent.id);
  assert.ok(restored, 'exact Agent session identity resumed');
  assert.ok(restored.packageTools.some(item => item.name === toolName), 'instance-bound skill tool recomputed on reactivation');
  assert.ok(restored.row.options.tools.some(item => item.name === toolName), 'skill tool remounted on the resumed Host row');
});

test('reactivation fails atomically when a recorded session is gone', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-gone');
  const retired = c.root.registry.instance(instanceId);
  const missing = retired.retiredSessions[0];
  c.runtime.ctx.sessionQuery = { async readSurface(id) { if (id === missing.id) throw new Error('gone'); return { events: [{ seq: 0 }] }; } };
  activateTask(c, instanceId);
  const result = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(result.status, 'resume_failed');
  assert.deepEqual(result.missingSessions.map(item => item.sessionId), [missing.id]);
  assert.equal(c.root.registry.instance(instanceId).status, 'retired');
  assert.equal(c.runtime.members.has(missing.id), false);
});

test('list_active_tasks exposes retired instance aliases for reactivation', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-list');
  const listed = await c.invoke('Coordinator', 'list_active_tasks');
  const retired = (listed.retiredInstances ?? []).find(item => item.id === instanceId);
  assert.equal(retired?.alias, 'resume-list');
  assert.equal(retired?.status, 'retired');
});

test('reactivation by alias resolves the unique retired instance', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-by-alias');
  activateTask(c, instanceId);
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { alias: 'resume-by-alias', reason: 'continue' });
  assert.equal(resumed.status, 'idle', JSON.stringify(resumed));
  assert.equal(c.root.registry.instance(instanceId).status, 'idle');
});

test('an empty role surface still counts as an existing session for atomic reactivation', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-empty');
  c.runtime.ctx.sessionQuery = { async readSurface() { return {}; } };
  activateTask(c, instanceId);
  const result = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(result.status, 'idle', JSON.stringify(result));
  assert.equal(c.root.registry.instance(instanceId).status, 'idle');
});

function archivedTask(c, instanceId, id) {
  c.root.context.state.tasks.push({ id, state: 'archived', createdAt: 1, archivedAt: 2, callIds: [], instanceIds: [instanceId] });
}

test('an existing zero-turn session is resumable, not reported missing', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-empty');
  c.runtime.ctx.sessionQuery = { async readSurface() { return { events: [] }; } };
  activateTask(c, instanceId);
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(resumed.status, 'idle');
  assert.equal(c.root.registry.instance(instanceId).status, 'idle');
});

test('reactivation reports a structured failure when resumeRole throws', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-throw');
  c.adapter.resumeRole = async () => {
    const error = new Error('Copied role permission preset is unavailable or unsafe');
    error.code = 'PERMISSION';
    throw error;
  };
  activateTask(c, instanceId);
  const result = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(result.status, 'resume_failed');
  assert.equal(result.errors[0].code, 'PERMISSION');
  assert.match(result.errors[0].message, /permission preset/);
  assert.equal(c.root.registry.instance(instanceId).status, 'retired');
  assert.equal(c.runtime.members.has(result.errors[0].sessionId), false);
});

test('reactivation reports every archived task sharing the instance', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-shared');
  archivedTask(c, instanceId, 'task-a');
  archivedTask(c, instanceId, 'task-b');
  activateTask(c, instanceId);
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(resumed.status, 'idle');
  assert.ok(resumed.sharedWith.includes('task-a'));
  assert.ok(resumed.sharedWith.includes('task-b'));
});

test('reactivation restores a root + child subtree', async t => {
  const c = await conversation(t);
  const { instanceId, sessions } = await retiredTeam(c, 'resume-tree');
  const rootInstance = c.root.registry.instance(instanceId);
  const childId = 'instance-child-test';
  const childSessions = rootInstance.retiredSessions.map((session, index) => ({ ...session, id: `${session.id}-child-${index}`, instanceId: childId }));
  c.root.record.moduleInstances.push({
    ...rootInstance, id: childId, alias: 'child', ownerGroupId: instanceId, status: 'retired',
    retiredAt: Date.now(), retirementReason: 'test child retirement', retiredSessions: childSessions, activeCallIds: [],
  });
  activateTask(c, instanceId);
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(resumed.status, 'idle');
  assert.equal(resumed.subtree.length, 2);
  assert.equal(c.root.registry.instance(childId).status, 'idle');
  for (const session of [...sessions, ...childSessions.map(session => session.id)]) assert.equal(c.runtime.members.has(session), true);
});

test('the watchdog does not retire a group whose active task references it', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-race');
  archivedTask(c, instanceId, 'task-old');
  activateTask(c, instanceId);
  await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  const retirement = await c.runtime.retireCompletedTaskGroups(c.root);
  assert.equal(retirement.retired.length, 0);
  assert.equal(c.root.registry.instance(instanceId).status, 'idle');
});

test('a reactivated group with only archived tasks is retired again', async t => {
  const c = await conversation(t);
  const { instanceId } = await retiredTeam(c, 'resume-race2');
  archivedTask(c, instanceId, 'task-old');
  const resumed = await c.invoke('Coordinator', 'reactivate_group', { instanceId, reason: 'continue' });
  assert.equal(resumed.status, 'idle', JSON.stringify(resumed));
  const retirement = await c.runtime.retireCompletedTaskGroups(c.root);
  assert.deepEqual(retirement.retired, [instanceId]);
  assert.equal(c.root.registry.instance(instanceId).status, 'retired');
});

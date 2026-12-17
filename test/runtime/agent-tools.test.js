import test from 'node:test';
import assert from 'node:assert/strict';
import {
  agentToolDefinitions,
  agentToolNames,
  waitForAgentToolDefinitions,
  waitForAgentToolNames,
} from '../../src/runtime/agent-tools.js';

test('uses the DSH 0.3 getAll registry without calling the removed schemas API', () => {
  const definitions = [{ name: 'read', description: 'Read a file', parameters: { type: 'object' } }];
  const agent = { ctx: { tools: {
    getAll(scope) {
      assert.equal(scope, agent);
      return definitions;
    },
    schemas() { throw new Error('schemas must not be called when getAll exists'); },
  } } };
  assert.equal(agentToolDefinitions(agent), definitions);
  assert.deepEqual(agentToolNames(agent), ['read']);
});

test('falls back to the DSH 0.2 schemas registry', () => {
  const agent = { ctx: { tools: { schemas: scope => scope === agent ? [{ name: 'glob' }] : [] } } };
  assert.deepEqual(agentToolNames(agent), ['glob']);
});

test('uses the host tools service without reading an inactive Agent context', () => {
  const agent = { get ctx() { throw new Error('Agent context is inactive'); } };
  const definitions = [{ name: 'read' }];
  assert.deepEqual(agentToolNames(agent, { getAll: scope => scope === agent ? definitions : [] }), ['read']);
});

test('waits for a transiently unavailable DSH 0.3 tool registry', async () => {
  let attempts = 0;
  const definitions = [{ name: 'bash' }];
  const tools = { getAll() {
    if (++attempts < 3) throw Object.assign(new Error('registry unavailable'), { code: 'TOOL_REGISTRY_UNAVAILABLE' });
    return definitions;
  } };
  assert.equal(await waitForAgentToolDefinitions({ id: 'agent' }, tools, { delayMs: 1 }), definitions);
  assert.equal(attempts, 3);
  assert.deepEqual(await waitForAgentToolNames({ id: 'agent' }, { getAll: () => definitions }, { delayMs: 1 }), ['bash']);
});

test('does not retry unrelated tool registry failures', async () => {
  let attempts = 0;
  const tools = { getAll() { attempts++; throw new Error('unrelated failure'); } };
  await assert.rejects(waitForAgentToolDefinitions({ id: 'agent' }, tools, { delayMs: 1 }), /unrelated failure/);
  assert.equal(attempts, 1);
});

test('fails closed when no tool registry is available', () => {
  assert.throws(() => agentToolNames({ ctx: { tools: {} } }), /tool registry is unavailable/);
});

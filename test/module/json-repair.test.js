import test from 'node:test';
import assert from 'node:assert/strict';
import { repairJsonClosers, toolCallsFromAttempt, diagnoseToolCall } from '../../src/runtime/json-repair.js';

test('repairs a payload that only lacks final closing braces', () => {
  const repaired = repairJsonClosers('{"outputs":{"result":{"summary":"ok"}}');
  assert.equal(repaired.ok, true);
  assert.equal(repaired.appended, '}');
  assert.equal(repaired.depth, 1);
  assert.deepEqual(JSON.parse(repaired.repaired), { outputs: { result: { summary: 'ok' } } });
});

test('repairs multiple missing closers in reverse order', () => {
  const repaired = repairJsonClosers('{"a":[{"b":"c"}');
  assert.equal(repaired.ok, true);
  assert.equal(repaired.appended, ']}');
  assert.deepEqual(JSON.parse(repaired.repaired), { a: [{ b: 'c' }] });
});

test('ignores braces and brackets inside strings and escaped quotes', () => {
  const repaired = repairJsonClosers('{"text":"a } ] \\" b","nested":{"ok":true}');
  assert.equal(repaired.ok, true);
  assert.equal(repaired.appended, '}');
  assert.deepEqual(JSON.parse(repaired.repaired), { text: 'a } ] " b', nested: { ok: true } });
});

test('rejects unterminated strings instead of guessing a quote', () => {
  const repaired = repairJsonClosers('{"text":"unfinished');
  assert.equal(repaired.ok, false);
  assert.equal(repaired.reason, 'unterminated-string');
});

test('rejects trailing commas and other non-closer syntax errors', () => {
  const repaired = repairJsonClosers('{"a":1,');
  assert.equal(repaired.ok, false);
  assert.equal(repaired.reason, 'invalid-after-closing');
});

test('rejects extra content after a complete root', () => {
  const repaired = repairJsonClosers('{"a":1} {"b":2}');
  assert.equal(repaired.ok, false);
  assert.equal(repaired.reason, 'content-after-root');
});

test('rejects mismatched closers', () => {
  const repaired = repairJsonClosers('{"a":[1}');
  assert.equal(repaired.ok, false);
  assert.equal(repaired.reason, 'mismatched-closer');
});

test('leaves an already valid payload unchanged', () => {
  const repaired = repairJsonClosers('{"a":1}');
  assert.equal(repaired.ok, true);
  assert.equal(repaired.appended, '');
  assert.equal(repaired.repaired, '{"a":1}');
});

test('extracts the last failed tool call from a stored attempt stream', () => {
  const events = [{
    type: 'assistant/attempt',
    data: { stream: [
      { type: 'chunk', chunk: { type: 'block-start', index: 0, blockType: 'tool-call' } },
      { type: 'chunk', chunk: { type: 'tool-call-chunks', index: 0, id: 'call-1', name: 'submit_report', args: ['{"outputs":{"result":', '{"summary":"ok"}}'] } },
      { type: 'chunk', chunk: { type: 'finish', reason: { kind: 'error' } } },
    ] },
  }];
  const calls = toolCallsFromAttempt(events);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, 'submit_report');
  assert.equal(calls[0].text, '{"outputs":{"result":{"summary":"ok"}}');
});

test('supports live tool-call-delta chunks', () => {
  const events = [{
    type: 'assistant/attempt',
    data: { stream: [
      { type: 'chunk', chunk: { type: 'block-start', index: 2, blockType: 'tool-call' } },
      { type: 'chunk', chunk: { type: 'tool-call-delta', index: 2, id: 'call-2', name: 'submit_plan', argumentsDelta: '{"operation":"work"' } },
      { type: 'chunk', chunk: { type: 'tool-call-delta', index: 2, argumentsDelta: ',"target":{"agentId":"a"}}' } },
    ] },
  }];
  const calls = toolCallsFromAttempt(events);
  assert.equal(calls[0].name, 'submit_plan');
  assert.equal(calls[0].text, '{"operation":"work","target":{"agentId":"a"}}');
});

test('diagnoses a missing closing brace without echoing the whole payload', () => {
  const diagnosis = diagnoseToolCall({ name: 'submit_report', text: '{"outputs":{"result":{"summary":"ok"}}' },
    new Error('Tool call "submit_report": Expected \',\' or \'}\' after property value in JSON at position 30\nReceived arguments: {...}'));
  assert.equal(diagnosis.ok, true);
  assert.equal(diagnosis.appended, '}');
  assert.equal(diagnosis.depth, 1);
  assert.match(diagnosis.parserError, /Expected/);
  assert.ok(diagnosis.tail.length <= 160);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { deliveryView, reportNotes } from '../../src/runtime/delivery-view.js';
import { compactNotice } from '../../src/runtime/model-projection.js';
import { dashboardReadModel } from '../../src/dashboard/read-model.js';
import { TaskBoard } from '../../src/dashboard/task-board.js';

const preview = { summary: 'First version', version: 'V2', verificationGap: 'Browser untested', path: 'play.html', at: 10, hidden: 'PRIVATE' };
const result = { summary: 'Finished', nextAction: 'Director decision', verificationGap: 'Audio untested', artifacts: ['play.html', { path: 'image.png', hidden: 'PRIVATE' }], evidence: ['PRIVATE'] };

test('bounded relay keeps only reported references and advice, not arbitrary outputs or evidence', () => {
  const view = deliveryView({ result, previews: [preview] });
  assert.equal(view.preview.path, preview.path);
  assert.doesNotMatch(JSON.stringify(view), /PRIVATE/);
  const notice = compactNotice({ purpose: 'module-result', result: { ...result, summary: 'x'.repeat(600), artifacts: [...result.artifacts, 'a.md', 'b.md'] } });
  assert.equal(notice.result.summary.length, 300);
  assert.equal(notice.result.artifacts.length, 3);
  assert.equal(notice.result.artifactsOmitted, 1);
  assert.equal(notice.result.nextAction, result.nextAction);
  assert.doesNotMatch(JSON.stringify(notice), /PRIVATE/);
  assert.throws(() => reportNotes({ nextAction: 'a'.repeat(301) }), /nextAction/);
});

test('existing task card renders a non-blocking preview and subsequent result without leaking evidence', async () => {
  const call = { id: 'call', instanceId: 'instance', status: 'succeeded', acceptance: 'pending', objective: 'Goal', finishedAt: 20, result, previews: [preview] };
  const next = { ...call, id: 'newer', finishedAt: 30, previews: [], result: { ...result, summary: 'Latest revision' } };
  const task = { id: 'task', state: 'active', callIds: [call.id, next.id], instanceIds: ['instance'] };
  const root = { id: 'root', record: { moduleCalls: [call, next] } };
  const state = await dashboardReadModel({}, { status: () => ({ tasks: [task], calls: [call, next] }) }, root);
  assert.doesNotMatch(JSON.stringify(state), /PRIVATE/);
  const html = renderToStaticMarkup(React.createElement(TaskBoard, { activeTasks: state.tasks, calls: state.calls, instances: [], state, button: () => null }));
  for (const text of ['V2', 'play.html', '复制预览路径', 'Browser untested', 'Latest revision', 'Director decision', 'Audio untested']) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /Finished|href=/);
});

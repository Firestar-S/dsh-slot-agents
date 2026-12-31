import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AssetWorkspace } from '../../src/dashboard/asset-workspace.js';
import { readPositionPermissions, changePositionPermission, PositionPermissionRows } from '../../src/dashboard/position-permissions.js';

const rootId = 'root &1';
const reference = { id: 'simulation', revision: 3, hash: 'a'.repeat(64) };
const saved = { key: 'b'.repeat(64), moduleRef: reference, definitionHash: 'c'.repeat(64),
  position: 'runner', preset: 'danger-full-access', tools: ['read', 'bash'] };
const row = { ...saved, needsGrant: true, granted: false };
const snapshot = { workspace: '/project/work', rows: [row], rootMode: 'workspace-write' };
const context = { rootId, reference, snapshot, row, current: () => true };
const markup = (component, props) => renderToStaticMarkup(React.createElement(component, props));

test('asset workspace offers global revocation without opening a module; only grantable rows get approval controls', () => {
  assert.match(markup(AssetWorkspace, { rootId }), /本工作区岗位授权/);
  assert.doesNotMatch(markup(AssetWorkspace, { rootId, toolsOnly: true }), /本工作区岗位授权/);
  const rows = [row, { ...row, key: '2', position: 'writer', granted: true },
    { ...row, key: '3', position: 'reader', preset: 'read-only', needsGrant: false },
    { ...row, key: '4', position: 'broken', error: '授权失败' }];
  const html = markup(PositionPermissionRows, { rows, reference });
  assert.match(html, /runner.*完全访问.*需授权.*read、bash.*允许并记住/s);
  assert.match(html, /writer.*已记住.*撤销.*reader.*只读.*无需额外授权.*broken.*授权失败/s);
  assert.equal(html.match(/<button/g).length, 2);
  assert.match(markup(PositionPermissionRows, { rows: [], reference }), /没有明确申请权限/);
});

test('version query pins all three reference fields; grant only sends the exact reference and confirmed key', async () => {
  const result = await readPositionPermissions(async path => {
    const [name, query] = path.split('?');
    assert.equal(name, '/position-permissions');
    assert.deepEqual(Object.fromEntries(new URLSearchParams(query)), { rootId, ...reference, revision: '3' });
    return { workspace: snapshot.workspace, rootMode: snapshot.rootMode, positions: [row], grants: [] };
  }, rootId, reference);
  assert.deepEqual(result, snapshot);
  let prompt;
  const requests = [];
  const changed = await changePositionPermission({ ...context, snapshot: result, host: { confirm(value) { prompt = value; return true; } },
    request: async (...args) => { requests.push(args); return { ok: true }; } });
  assert.equal(changed, true);
  assert.deepEqual(requests, [['/position-grant', { rootId, ...reference, key: row.key, confirm: 'grant' }]]);
  for (const text of [snapshot.workspace, 'simulation@3', row.position, row.preset, '所有', '不限于', '某条命令', '工作区外',
    '撤销不会停止', 'bash', reference.hash, row.definitionHash]) assert.ok(prompt.includes(text), text);
});

test('workspace grants remain independently revocable, even without a module version in the catalog', async () => {
  const result = await readPositionPermissions(async path => {
    assert.equal(path, '/position-permissions?rootId=root+%261');
    return { workspace: snapshot.workspace, grants: [saved] };
  }, rootId);
  const html = markup(PositionPermissionRows, result);
  assert.match(html, /simulation@3 · runner.*完全访问.*撤销/s);
  assert.doesNotMatch(html, /允许并记住/);
  const request = async (path, body) => {
    assert.equal(path, '/position-revoke');
    assert.deepEqual(body, { rootId, key: saved.key, confirm: 'revoke' });
    return { ok: true };
  };
  const host = { confirm(message) { assert.match(message, /撤销不会停止正在执行的操作/); return true; } };
  assert.equal(await changePositionPermission({ request, rootId, snapshot: result, row: saved, host, current: () => true }), true);
});

test('stale or mismatched previews, absent confirmations and cancelled dialogs cannot authorize', async () => {
  const other = { ...reference, revision: 4 };
  const request = async () => assert.fail('unexpected mutation');
  const params = { ...context, request, host: { confirm: () => assert.fail('unexpected dialog') } };
  await assert.rejects(readPositionPermissions(async () => ({ workspace: snapshot.workspace, positions: [row] }), rootId, other), /不符/);
  for (const invalid of [{ key: '' }, { definitionHash: '' }, { workspace: '/other' }]) {
    await assert.rejects(readPositionPermissions(async () => ({ workspace: snapshot.workspace, positions: [{ ...row, ...invalid }] }), rootId, reference), /不符/);
  }
  await assert.rejects(changePositionPermission({ ...params, reference: other }), /变化/);
  await assert.rejects(changePositionPermission({ ...params, row: { ...row } }), /变化/);
  await assert.rejects(changePositionPermission({ ...params, host: {} }), /人工确认/);
  assert.equal(await changePositionPermission({ ...params, current: () => false }), false);
  assert.equal(await changePositionPermission({ ...params, host: { confirm: () => false } }), false);
  let live = true;
  assert.equal(await changePositionPermission({ ...params, current: () => live, host: { confirm() { live = false; return true; } } }), false);
});

test('unknown or rejected authorization results are not reported as success', async () => {
  const params = { ...context, host: { confirm: () => true } };
  await assert.rejects(changePositionPermission({ ...params, request: async () => ({}) }), /未确认/);
  await assert.rejects(changePositionPermission({ ...params, request: async () => { throw new Error('版本已变化'); } }), /版本已变化/);
});

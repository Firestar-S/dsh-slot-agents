import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { saAssetKindLabel } from '../../src/dashboard/zh-cn.js';
import { DependencyView } from '../../src/dashboard/dependency-view.js';

const dependencyTestSource = (await readFile(new URL('../../src/dashboard/dependency-view.js', import.meta.url), 'utf8')).replace(/\r\n?/g, '\n').replace(/^import .*;\n/gm, '').replace(/^export /gm, '');
const dependencyTestRef = { id: 'asset / &', revision: 2, hash: 'a'.repeat(64) };
const dependencyTestData = () => ({ nodes: [{ key: 'root', kind: 'modules', ref: dependencyTestRef, title: '<script>root</script>', status: 'resolved' }, { key: 'skill', kind: 'skills', ref: { ...dependencyTestRef, id: 'skill' }, title: '<img onerror=x>', status: 'error' }, { key: 'inexact', kind: 'documents', ref: { id: 'unknown' } }], edges: [{ from: 'root', to: 'skill', relation: '<relation>', position: 0 }, { from: 'skill', to: 'root', relation: 'extends' }], coverage: { complete: false, truncated: true }, errors: [{ code: 'cycle', message: '<cycle detected>' }, { code: 'DEPENDENCY_LIMIT', message: 'Dependency traversal was truncated by the node or depth limit.', key: 'root' }], readOnly: true });
const dependencyTestDeferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const dependencyTestNodes = tree => !tree || typeof tree !== 'object' ? [] : Array.isArray(tree) ? tree.flatMap(dependencyTestNodes) : [tree, ...dependencyTestNodes(tree.props?.children)];
function dependencyTestHarness(initial = {}) {
  const states = [], refs = [], effects = [], requests = [];
  let cursor = 0, refCursor = 0, effectCursor = 0;
  let props = { rootId: 'root /', kind: 'modules', reference: dependencyTestRef, request: async (...args) => { requests.push(args); return dependencyTestData(); }, ...initial };
  const context = vm.createContext({ h: React.createElement, saAssetKindLabel, URLSearchParams, AbortController,
    useState(initial) { const index = cursor++; if (!(index in states)) states[index] = initial; return [states[index], value => { states[index] = typeof value === 'function' ? value(states[index]) : value; }]; },
    useRef(initial) { const index = refCursor++; return refs[index] ??= { current: initial }; },
    useEffect(fn, deps) { const index = effectCursor++, old = effects[index]; if (!old || deps.some((dep, i) => dep !== old.deps[i])) { old?.cleanup?.(); effects[index] = { deps, pending: fn }; } },
  });
  vm.runInContext(`${dependencyTestSource}\nthis.View = DependencyView;`, context);
  return { requests, render(next = {}) { props = { ...props, ...next }; cursor = refCursor = effectCursor = 0; const tree = context.View(props); for (const effect of effects) if (effect.pending) { effect.cleanup = effect.pending(); delete effect.pending; } return tree; },
    find(label) { const node = dependencyTestNodes(this.render()).find(node => node.props?.['aria-label'] === label || node.props?.children === label); assert.ok(node, `Missing ${label}`); return node; },
    click(label = '加载依赖') { return this.find(label).props.onClick(); }, html() { return renderToStaticMarkup(this.render()); }, unmount() { effects.forEach(effect => effect.cleanup?.()); },
  };
}

test('dependency SSR is explicit, read-only, safe and performs no request', () => {
  let requests = 0;
  const html = renderToStaticMarkup(React.createElement(DependencyView, { rootId: 'root', kind: 'modules', reference: { ...dependencyTestRef, id: '<unsafe>' }, request() { requests++; } }));
  assert.equal(requests, 0); assert.match(html, /加载依赖/); assert.match(html, /只读/);
  assert.match(html, /不代表授权或执行顺序/); assert.match(html, /不会自动递归获取节点/);
  assert.match(html, /&lt;unsafe&gt;/); assert.doesNotMatch(html, /<unsafe>|<svg|<script>/);
});

test('only Load fetches encoded exact GET once; structures preserve errors, limits, cycles and safe text', async () => {
  const view = dependencyTestHarness(); view.render(); assert.equal(view.requests.length, 0);
  await view.click(); assert.equal(view.requests.length, 1);
  const [path, body, signal] = view.requests[0], url = new URL(path, 'http://local');
  assert.equal(url.pathname, '/asset-dependencies'); assert.equal(body, undefined); assert.equal(signal.aborted, false);
  assert.deepEqual(Object.fromEntries(url.searchParams), { rootId: 'root /', kind: 'modules', id: dependencyTestRef.id, revision: '2', hash: dependencyTestRef.hash });
  const html = view.html();
  for (const pattern of [/依赖覆盖不完整/, /依赖遍历已截断/, /状态：已解析/, /状态：解析失败/, /未知（未校验）/, /达到节点数量或深度上限.*DEPENDENCY_LIMIT/, /&lt;cycle detected&gt;/, /岗位：0/, /root → skill/, /skill → root · 关系：继承/]) assert.match(html, pattern);
  assert.match(html, /&lt;script&gt;root&lt;\/script&gt;/); assert.match(html, /&lt;img onerror=x&gt;/); assert.match(html, /&lt;relation&gt;/);
  assert.doesNotMatch(html, /<script>|<img |状态：有效/); assert.equal(view.requests.length, 1);
});

test('dependency relations distinguish aliases from positions and translate port diagnostics', async () => {
  const edges = [['default'], ['default', 'worker'], ['module', 'child'], ['binding', 'child'], ['tools', 'echo']]
    .map(([relation, position]) => ({ from: 'root', to: 'target', relation, position }));
  const messages = ['Dependency port type is unavailable.', 'An authored port binding is invalid.', 'Reference has no native catalog kind.',
    'An authored port map is invalid.', 'An authored port is invalid.', 'An authored interface is invalid.', 'An authored binding map is invalid.'];
  const errors = messages.map(message => ({ key: 'root', message }));
  const view = dependencyTestHarness({ request: async () => ({ ...dependencyTestData(), edges, errors }) });
  await view.click();
  const html = view.html();
  for (const label of ['端口默认值引用</li>', '端口默认值引用 · 岗位：worker', '子模块引用 · 子模块别名：child', '子模块输入绑定 · 子模块别名：child',
    '工具包引用 · 工具别名：echo', '无法确定端口类型', '端口绑定无效', '资产目录不支持此引用类型', '端口映射无效', '端口无效', '模块接口无效', '子模块输入绑定映射无效']) assert.ok(html.includes(label), label);
  for (const message of messages) assert.ok(!html.includes(message));
  assert.doesNotMatch(html, /岗位：(child|echo)|关系：(default|binding)/);
});

test('node events use exact typed reference and newest callback without recursive IO', async () => {
  const selected = [], view = dependencyTestHarness({ onSelect: () => assert.fail('old callback') }); await view.click();
  const retained = view.find('查看依赖 skill').props.onClick;
  view.render({ onSelect: (kind, ref) => selected.push([kind, ref]) }); retained();
  assert.deepEqual(JSON.parse(JSON.stringify(selected)), [['skills', { ...dependencyTestRef, id: 'skill' }]]);
  assert.equal(view.find('查看依赖 inexact').props.disabled, true); await view.click('查看依赖 inexact');
  assert.equal(selected.length, 1); assert.equal(view.requests.length, 1);
});

test('latest request wrapper is used by retained Load handler while loaded data survives rerenders', async () => {
  const view = dependencyTestHarness(); await view.click(); const retained = view.find('加载依赖').props.onClick;
  let newRequests = 0;
  view.render({ reference: { ...dependencyTestRef }, request: async () => { newRequests++; return { ...dependencyTestData(), coverage: { complete: true }, errors: [] }; } });
  assert.match(view.html(), /状态：已解析/); await retained();
  assert.equal(newRequests, 1); assert.equal(view.requests.length, 1); assert.match(view.html(), /依赖覆盖完整/); assert.match(view.html(), /不保证依赖有效/);
});

test('every root/kind/exact-ref switch revokes old async, callbacks and retained events', async () => {
  for (const change of [{ rootId: 'new' }, { kind: 'skills' }, { reference: { ...dependencyTestRef, id: 'new' } }, { reference: { ...dependencyTestRef, revision: 3 } }, { reference: { ...dependencyTestRef, hash: 'b'.repeat(64) } }]) {
    const deferred = dependencyTestDeferred(), calls = [], errors = [], selections = [];
    const view = dependencyTestHarness({ request: (...args) => { calls.push(args); return deferred.promise; }, onError: error => errors.push(error), onSelect: (...args) => selections.push(args) });
    const retainedLoad = view.find('加载依赖').props.onClick, pending = retainedLoad();
    assert.equal(view.find('加载依赖').props.disabled, true); await retainedLoad(); assert.equal(calls.length, 1);
    view.render(change); assert.equal(calls[0][2].aborted, true); await retainedLoad(); assert.equal(calls.length, 1);
    deferred.resolve(dependencyTestData()); await pending;
    assert.doesNotMatch(view.html(), /状态：已解析/); assert.equal(errors.length, 0); assert.equal(selections.length, 0);
  }
  const view = dependencyTestHarness({ onSelect: () => assert.fail('revoked select') }); await view.click();
  const oldSelect = view.find('查看依赖 root').props.onClick; view.render({ rootId: 'new' }); oldSelect();
});

test('failures and malformed readOnly responses stay visible; unmount suppresses late errors', async () => {
  const errors = [], view = dependencyTestHarness({ request: async () => { throw new Error('<denied>'); }, onError: error => errors.push(error) });
  await view.click(); assert.equal(errors[0].message, '<denied>'); assert.match(view.html(), /&lt;denied&gt;/);
  view.render({ request: async () => ({ ...dependencyTestData(), readOnly: false }) }); await view.click(); assert.match(view.html(), /只读依赖响应无效/);
  const deferred = dependencyTestDeferred(); view.render({ request: () => deferred.promise }); const pending = view.click(); view.unmount(); deferred.reject(new Error('late')); await pending; assert.equal(errors.length, 2);
});

test('missing exact reference cannot fetch; classic stripped source has prefixed helpers', async () => {
  const view = dependencyTestHarness({ reference: null }); assert.equal(view.find('加载依赖').props.disabled, true); await view.click(); assert.equal(view.requests.length, 0);
  assert.match(view.html(), /请选择一个资产的精确版本引用/);
  new vm.Script(dependencyTestSource);
  assert.ok([...dependencyTestSource.matchAll(/^const ([\w]+)/gm)].every(match => match[1].startsWith('dependency')));
});

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { importMarkdown, downloadMarkdown, MarkdownPreview, documentDiff, resultDocuments, DocumentEditor } from '../../src/dashboard/document-view.js';
import { AssetWorkspace } from '../../src/dashboard/asset-workspace.js';

const markup = (component, props) => renderToStaticMarkup(React.createElement(component, props));

test('Markdown import and download preserve UTF-8 BOM, CRLF, Unicode and final newline', async t => {
  const text = '\uFEFF# 标题\r\n😀\r\n';
  const file = new File([text], 'brief.MD');
  const definition = await importMarkdown(file);
  assert.deepEqual(definition, { id: 'brief', title: '标题', text });
  let blob, clicked;
  const link = { click() { clicked = true; } };
  t.after(() => { delete globalThis.document; });
  globalThis.document = { createElement: () => link };
  t.mock.method(URL, 'createObjectURL', value => { blob = value; return 'blob:test'; });
  downloadMarkdown(definition);
  assert.equal(link.download, 'brief.md');
  assert.ok(clicked);
  assert.deepEqual(await blob.arrayBuffer(), await file.arrayBuffer());
  await assert.rejects(importMarkdown(new File(['x'], 'bad.html')), /\.md/);
  await assert.rejects(importMarkdown(new File([new Uint8Array([255])], 'bad.md')), /utf-8/i);
  await assert.rejects(importMarkdown(new File(['字'.repeat(180000)], 'large.md')), /512/);
});

test('preview represents formatting but renders markup and remote resources as text', () => {
  const html = markup(MarkdownPreview, { text: '# 标题\n- **内容**\n- `code`\n> quote\n```\n<script>x</script>\n```\n![img](https://example.com)\n<img src=x>' });
  assert.match(html, /<h3>标题<\/h3>/);
  assert.match(html, /<li><strong>内容<\/strong><\/li>/);
  assert.match(html, /<blockquote/);
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<(script|img|a )/);
  assert.match(markup(MarkdownPreview, { text: '\n'.repeat(3500) + 'END' }), /END/);
});

test('version diff handles separated edits, newline changes and bounded large rewrites', () => {
  assert.equal(documentDiff('a', 'a'), '正文相同');
  assert.equal(documentDiff('a\nb\nc\nd\ne', 'a\nB\nc\nD\ne'), '@@ -2,3 +2,3 @@\n- b\n+ B\n  c\n- d\n+ D');
  assert.match(documentDiff('a', 'a\n'), /\n\+ $/);
  assert.match(documentDiff('a\r\n', 'a\n'), /a␍/);
  assert.match(documentDiff('a\n'.repeat(2000), 'b\n'.repeat(2000)), /- a\n\+ b/);
});

test('conversion selects a full typed output rather than a paged call excerpt', () => {
  const text = '# ' + '文'.repeat(5000);
  const docs = resultDocuments({ status: 'succeeded', result: { outputs: { answer: { value: text }, flag: { value: false }, data: { value: { key: 1 } } }, summary: '摘要' } });
  assert.deepEqual(docs.map(doc => doc.text), [text, 'false', '{\n  "key": 1\n}', '摘要']);
  assert.throws(() => resultDocuments({ status: 'running' }));
});

test('document edit locks draft identity, blocks oversized saves, and has no approval action', () => {
  const html = markup(DocumentEditor, { source: { draftId: 'd', definition: { id: 'brief', text: '文'.repeat(180000) } } });
  assert.match(html, /disabled="" value="brief"/);
  assert.match(html, /disabled="">保存草稿/);
  assert.doesNotMatch(html, /批准并发布/);
  assert.doesNotMatch(markup(AssetWorkspace, { rootId: 'r', toolsOnly: true }), /Markdown|模块结果转草稿/);
});

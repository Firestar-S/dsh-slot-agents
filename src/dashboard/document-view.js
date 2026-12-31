import { h, useState } from './react.js';

const documentLimit = 512 * 1024;
const validDocumentId = id => /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(id) && !['constructor', 'prototype'].includes(id);
const docButton = (label, onClick, disabled = false) => h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick, disabled }, label);

export async function importMarkdown(file) {
  if (!/\.(md|markdown)$/i.test(file.name)) throw new Error('请选择 .md 或 .markdown 文件');
  if (file.size > documentLimit) throw new Error('正文超过 512 KiB');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
  if (text.includes('\0')) throw new Error('请选择 UTF-8 文本文件');
  const name = file.name.replace(/\.[^.]+$/, '');
  return { id: validDocumentId(name) ? name : '', title: text.match(/^\uFEFF?#[ \t]+(.+)$/m)?.[1] ?? name, text };
}

export function downloadMarkdown({ id, text }) {
  const link = document.createElement('a');
  link.download = `${(id || 'document').replace(/[^A-Za-z0-9._-]/g, '-')}.md`;
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
}

// Only create React text nodes and fixed tags. No HTML, active links or remote resources.
export function MarkdownPreview({ text }) {
  const blocks = [];
  const lines = text.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  const inline = line => line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, key) => key % 2 === 0 ? part
    : part.startsWith('`') ? h('code', { key }, part.slice(1, -1)) : h('strong', { key }, part.slice(2, -2)));
  let i = 0;
  // Bound DOM work on generated or very large documents; source remains complete.
  if (lines.length > 3000 || text.length > 100000) return h('div', null, h('p', { className: 'sa-muted' }, '长文档显示完整 Markdown 原文。'), h('pre', { className: 'sa-code' }, text));
  while (i < lines.length) {
    const key = i, line = lines[i++];
    if (!line.trim()) continue;
    const heading = /^(#{1,6})\s+(.+)/.exec(line);
    const list = /^([-*+]|\d+\.)\s+/.exec(line);
    if (line.startsWith('```')) {
      const start = i;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) i++;
      blocks.push(h('pre', { key, className: 'sa-code' }, lines.slice(start, i++).join('\n')));
    } else if (heading) blocks.push(h(`h${Math.min(6, heading[1].length + 2)}`, { key }, inline(heading[2])));
    else if (list) {
      const ordered = list[1].endsWith('.'), marker = ordered ? /^\d+\.\s+/ : /^[-*+]\s+/;
      while (i < lines.length && marker.test(lines[i])) i++;
      blocks.push(h(ordered ? 'ol' : 'ul', { key, start: ordered ? parseInt(list[1], 10) : undefined },
        lines.slice(key, i).map((item, index) => h('li', { key: index }, inline(item.replace(marker, ''))))));
    } else blocks.push(h(line.startsWith('> ') ? 'blockquote' : 'div', { key, style: { whiteSpace: 'pre-wrap', marginTop: !lines[key - 1]?.trim() ? '0.7em' : 0 } }, inline(line.replace(/^> /, ''))));
  }
  return h('article', { 'aria-label': 'Markdown 预览', style: { maxHeight: '42vh', overflow: 'auto', lineHeight: 1.65 } }, blocks);
}

export function DocumentView({ definition, edit, disabled }) {
  return h('section', null,
    h('div', { className: 'sa-card-sub' }, definition.title),
    h('p', { className: 'sa-muted' }, String(definition.description ?? ''), definition.tags?.length ? ` · ${definition.tags.join('、')}` : ''),
    h('div', { className: 'sa-top-actions' }, docButton('导出 Markdown', () => downloadMarkdown(definition)), edit && docButton(edit.label, edit.open, disabled)),
    h(MarkdownPreview, { text: definition.text }),
    h('details', null, h('summary', null, 'Markdown 原文'), h('pre', { className: 'sa-code' }, definition.text)));
}

// LCS for the changed range only; fall back to a whole hunk for large rewrites.
export function documentDiff(before, after) {
  if (before === after) return '正文相同';
  const a = before.split('\n'), b = after.split('\n');
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const width = endB - start + 1, size = (endA - start + 1) * width;
  const table = size <= 1000000 ? new Uint32Array(size) : null;
  if (table) for (let i = endA - 1; i >= start; i--) for (let j = endB - 1; j >= start; j--) {
    const k = (i - start) * width + j - start;
    table[k] = a[i] === b[j] ? table[k + width + 1] + 1 : Math.max(table[k + width], table[k + 1]);
  }
  const result = [`@@ -${start + 1},${endA - start} +${start + 1},${endB - start} @@`];
  let i = start, j = start;
  while (i < endA || j < endB) {
    const k = (i - start) * width + j - start;
    if (i < endA && j < endB && a[i] === b[j]) { result.push(`  ${a[i++]}`); j++; }
    else if (i < endA && (j === endB || !table || table[k + width] >= table[k + 1])) result.push(`- ${a[i++]}`);
    else result.push(`+ ${b[j++]}`);
  }
  return result.join('\n').replaceAll('\r', '␍');
}

export function resultDocuments(call) {
  if (call?.status !== 'succeeded' || !call.result) throw new Error('未找到成功调用的完整结果');
  const options = Object.entries(call.result.outputs ?? {}).map(([port, output]) => {
    const value = output && Object.hasOwn(output, 'value') ? output.value : output;
    const text = typeof value === 'string' ? value : typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2);
    return { port, text };
  });
  if (typeof call.result.summary === 'string') options.push({ port: '调用摘要', text: call.result.summary });
  return options;
}

export function DocumentEditor({ source, busy, onSave, onCancel }) {
  const [form, setForm] = useState({ id: '', title: '', description: '', tags: [], text: '', ...source.definition });
  const [tags, setTags] = useState(form.tags.join('、'));
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState(false);
  const disabled = busy || reading;
  const locked = !!(source.base || source.draftId);
  const input = { width: '100%', minWidth: 0, boxSizing: 'border-box' };
  const field = (key, label) => h('label', null, label, h('input', { style: input, disabled: disabled || (key === 'id' && locked), value: form[key],
    onChange: event => setForm({ ...form, [key]: event.target.value }) }));
  const load = async event => {
    const file = event.target.files?.[0]; event.target.value = '';
    if (!file || (form.text && !globalThis.confirm('替换编辑器中的正文？'))) return;
    setReading(true); setError('');
    try {
      const imported = await importMarkdown(file);
      setForm({ ...form, id: form.id || imported.id, title: form.title || imported.title, text: imported.text });
    } catch (err) { setError(err.message); } finally { setReading(false); }
  };
  const bytes = new TextEncoder().encode(form.text).length;
  const save = () => onSave({ ...form, format: 'slot-agents/document', version: 1, title: form.title.trim() || form.id,
    tags: tags === form.tags.join('、') ? form.tags : tags.split(/[,，、]/).map(tag => tag.trim()).filter(Boolean) });
  return h('section', { className: 'sa-card', 'aria-label': '文档草稿编辑器' },
    h('h3', { className: 'sa-card-sub' }, source.draftId ? '编辑文档草稿 · 保存后替换原草稿' : source.base ? `基于 ${source.base.id}@${source.base.revision} 创建草稿` : '新建文档草稿'),
    h('label', null, '导入 Markdown · UTF-8，最大 512 KiB ', h('input', { type: 'file', accept: '.md,.markdown', disabled, onChange: load, style: { maxWidth: '100%' } })),
    error ? h('p', { role: 'alert' }, error) : null,
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%,190px),1fr))', gap: 8 } },
      field('id', '文档 ID（英文或数字开头，可含 . _ -）'), field('title', '标题'), field('description', '描述'),
      h('label', null, '标签（顿号分隔）', h('input', { style: input, disabled, value: tags, onChange: event => setTags(event.target.value) }))),
    h('div', { className: 'sa-top-actions' }, docButton(preview ? '返回编辑' : '预览 Markdown', () => setPreview(!preview)), h('span', { className: 'sa-muted' }, `正文 ${bytes} / ${documentLimit} 字节`)),
    preview ? h(MarkdownPreview, { text: form.text }) : h('textarea', { 'aria-label': 'Markdown 正文', rows: 12, style: { ...input, resize: 'vertical', fontFamily: 'monospace' }, disabled, value: form.text,
      onChange: event => setForm({ ...form, text: event.target.value }) }),
    form.id && !validDocumentId(form.id) ? h('p', { role: 'alert' }, '请检查文档 ID（最多 120 字符，不能为 constructor 或 prototype）。') : null,
    h('div', { className: 'sa-top-actions' }, docButton('保存草稿', save, disabled || bytes > documentLimit || !validDocumentId(form.id)),
      docButton('导出 Markdown', () => downloadMarkdown(form), disabled), docButton('取消编辑', onCancel, disabled)));
}

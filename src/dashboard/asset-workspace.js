import { h, useEffect, useState } from './react.js';
import { DependencyView } from './dependency-view.js';
import { saAssetKindLabel } from './zh-cn.js';

export const ASSET_KINDS = ['modules', 'skills', 'documents', 'tools'];
export function packageToolExample({ id, revision, hash }) {
  return {
    tools: { custom_tool: { source: 'library', ref: { id, revision, hash } } },
    positions: { worker: { role: 'Agent', tools: { allow: ['custom_tool'] } } },
  };
}
const assetStringify = value => JSON.stringify(value, null, 2);
const assetExact = card => ({ id: card.id, revision: card.revision, hash: card.hash });
const assetObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const assetButton = (label, onClick, disabled = false) => h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick, disabled }, label);

/**
 * Read-only asset catalog plus the single human draft-approval surface.
 * Drafts are created by the Coordinator/Supervisor or programmatic seed/ops;
 * this component never creates, edits or derives a draft.
 */
export function AssetWorkspace({ rootId, request, onError, toolsOnly = false }) {
  const [kind, setKind] = useState(toolsOnly ? 'tools' : 'modules');
  const [query, setQuery] = useState('');
  const [listing, setListing] = useState(null);
  const [selected, setSelected] = useState(null);
  const [detail, setDetail] = useState(null);
  const [versions, setVersions] = useState(null);
  const [drafts, setDrafts] = useState([]);
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const fail = err => { const message = err?.message ?? String(err); setError(message); onError?.(message); };
  const loadDrafts = async () => {
    const result = await request(`/drafts?${new URLSearchParams({ rootId })}`);
    setDrafts(result.drafts ?? []);
  };
  const browse = async (nextKind = kind, nextQuery = query) => {
    setBusy(true); setError('');
    try {
      const result = await request(`/assets?${new URLSearchParams({ rootId, kind: nextKind, query: nextQuery })}`);
      setKind(nextKind); setQuery(nextQuery); setListing(result); setSelected(null); setDetail(null); setVersions(null);
    } catch (err) { fail(err); }
    finally { setBusy(false); }
  };
  useEffect(() => { browse(); if (!toolsOnly) loadDrafts().catch(fail); }, [rootId]);
  const select = async (card, offset = 0) => {
    const ref = assetExact(card);
    setBusy(true); setError(''); setSelected(ref); setDetail(null);
    try {
      const result = await request(`/asset?${new URLSearchParams({ rootId, kind, ...ref, offset: String(offset), limit: '4000' })}`);
      setDetail(result);
    } catch (err) { fail(err); }
    finally { setBusy(false); }
  };
  const loadVersions = async card => {
    setBusy(true); setError('');
    try { setVersions(await request(`/asset-versions?${new URLSearchParams({ rootId, kind, id: card.id })}`)); }
    catch (err) { fail(err); }
    finally { setBusy(false); }
  };
  const openPreview = async draftId => {
    setBusy(true); setError(''); setPreview(null);
    try { setPreview({ ...(await request(`/draft?${new URLSearchParams({ rootId, draftId })}`)), draftId, rootId }); }
    catch (err) { fail(err); }
    finally { setBusy(false); }
  };
  const approve = async () => {
    if (!preview || preview.rootId !== rootId || !preview.valid || !/^[a-f0-9]{64}$/.test(preview.contentHash ?? '')) throw new Error('请先打开通过校验的待批准草稿');
    const confirm = globalThis.window?.confirm ?? globalThis.confirm;
    if (typeof confirm !== 'function') throw new Error('发布需要可用的人工确认对话框');
    if (preview.reviewHash && !confirm.call(globalThis.window ?? globalThis, `已核对以下 ${preview.risks.length} 项敏感变更，确认继续？\n${preview.risks.slice(0, 8).map(risk => risk.path).join('\n')}\n请核查原文、工具权限、审核规则和附件差异。`)) return;
    if (!confirm.call(globalThis.window ?? globalThis, `批准并发布${saAssetKindLabel(preview.kind)}「${preview.definition.id}」吗？\n草稿：${preview.draftId}\n精确内容哈希：${preview.contentHash}\n发布不会执行代码。`)) return;
    setBusy(true); setError('');
    try {
      await request('/publish', { rootId, draftId: preview.draftId, expectedHash: preview.contentHash, reviewedRisks: preview.reviewHash });
      setPreview(null);
      await loadDrafts();
      await browse();
    } catch (err) { fail(err); }
    finally { setBusy(false); }
  };
  const quarantineSelected = async () => {
    if (!selected) return;
    const confirm = globalThis.window?.confirm ?? globalThis.confirm;
    if (typeof confirm !== 'function') throw new Error('删除需要可用的人工确认对话框');
    if (!confirm.call(globalThis.window ?? globalThis, `删除 ${selected.id}@${selected.revision} 吗？\n精确哈希：${selected.hash}\n包会移入 library/.trash，不会立即从磁盘永久删除。`)) return;
    const reason = globalThis.prompt?.('删除原因（写入回收区元数据，可留空）', '') ?? '';
    if (reason === null) return;
    setBusy(true); setError('');
    try {
      await request('/asset-quarantine', { rootId, kind, id: selected.id, revision: selected.revision, hash: selected.hash, reason });
      setSelected(null); setDetail(null); setVersions(null);
      if (!toolsOnly) await loadDrafts();
      await browse();
    } catch (err) { fail(err); }
    finally { setBusy(false); }
  };
  const discard = async () => {
    if (!preview?.draftId) return;
    const reason = globalThis.prompt?.('拒绝/丢弃此草稿的理由（写入审计）') ?? '';
    if (reason === null) return;
    setBusy(true); setError('');
    try {
      await request('/discard', { rootId, draftId: preview.draftId, reason });
      setPreview(null);
      await loadDrafts();
    } catch (err) { fail(err); }
    finally { setBusy(false); }
  };

  const entries = listing?.entries ?? listing?.cards ?? [];
  const page = detail?.page;
  return h('section', { className: 'sa-card sa-asset-workspace', 'aria-label': '资产工作区' },
    toolsOnly ? null : h('h2', { className: 'sa-card-title' }, '资产工作区 · 只读目录与人工批准'),
    toolsOnly ? null : h('p', { className: 'sa-muted' }, '草稿由 Coordinator/Supervisor 或程序产生；人类只批准/拒绝。这里不创建、不编辑、不执行资产。'),
    h('div', { className: 'sa-workbench-toolbar' },
      toolsOnly ? h('strong', null, '独立工具包') : h('select', { 'aria-label': '资产类型', value: kind, disabled: busy, onChange: event => browse(event.target.value, '') }, ...ASSET_KINDS.map(value => h('option', { key: value, value }, saAssetKindLabel(value)))),
      h('input', { type: 'search', 'aria-label': '搜索资产', value: query, disabled: busy, onChange: event => setQuery(event.target.value), placeholder: '按标题、id 或标签搜索',
        onKeyDown: event => { if (event.key === 'Enter' && !event.nativeEvent?.isComposing && rootId && !busy) { event.preventDefault(); browse(); } } }),
      assetButton('搜索', () => browse(), busy || !rootId),
      query ? assetButton('清除搜索', () => browse(kind, ''), busy || !rootId) : null),
    error ? h('p', { className: 'sa-alert sa-alert-error', role: 'alert' }, error) : null,
    listing && listing.coverage?.complete !== true ? h('p', { className: 'sa-alert', role: 'status' }, '目录覆盖不完整，未列出的条目不一定不存在。') : null,
    ...(listing?.errors ?? []).map((item, index) => h('p', { key: index, className: 'sa-muted' }, item.message ?? assetStringify(item))),
    h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(min(100%, 310px),1fr))', gap: '14px', alignItems: 'start' } },
      h('section', { className: 'sa-card', 'aria-label': '资产目录' },
        h('h3', { className: 'sa-card-sub' }, `目录 · ${entries.length}`),
        entries.length ? null : h('div', { className: 'sa-empty', role: 'status' }, busy ? '正在读取目录…' : error ? '目录未能加载，请重新搜索。' : '没有匹配的资产。'),
        ...entries.map(card => h('div', { className: 'sa-row', key: `${card.id}@${card.revision}:${card.hash}` },
          h('div', { className: 'sa-row-main' },
            h('div', { className: 'sa-row-title' }, card.title ?? card.id, card.scope === 'global' ? ' · 全局（只读）' : ' · 工作区'),
            h('div', { className: 'sa-row-meta' }, `${card.id}@${card.revision} · ${card.hash}`),
            (card.tags ?? []).length ? h('div', { className: 'sa-row-meta' }, `标签：${card.tags.join('、')}`) : null),
          h('div', { className: 'sa-card-right' }, assetButton('查看', () => select(card), busy), assetButton('版本', () => loadVersions(card), busy))))) ,
      h('section', { className: 'sa-card', 'aria-label': '精确版本详情' },
        h('h3', { className: 'sa-card-sub' }, '精确版本'),
        selected ? h('div', null,
          h('p', { className: 'sa-muted' }, `${selected.id}@${selected.revision} · ${selected.hash}`),
          kind === 'tools' && page ? h('details', null,
            h('summary', null, '模块引用示例 · 锁定此版本'),
            h('p', { className: 'sa-muted' }, '将以下片段合并到模块定义；将 worker 替换为目标岗位，保持两处别名一致。仅引用已审查的可信程序。'),
            h('pre', { className: 'sa-code' }, assetStringify(packageToolExample(selected)))) : null,
          detail?.scope === 'global' ? h('p', null, '全局资料库只读') : h('div', { className: 'sa-top-actions' }, assetButton('删除此版本（移入回收区）', quarantineSelected, busy || !detail))) : h('div', { className: 'sa-empty' }, '在目录中选择「查看」以读取资产详情。'),
        page ? h('div', null, h('pre', { className: 'sa-code', style: { maxHeight: '40vh' } }, page.content),
          h('div', { className: 'sa-pager' }, assetButton('上一页', () => select(selected, Math.max(0, page.offset - 4000)), busy || page.offset === 0),
            h('span', { className: 'sa-muted' }, `${page.offset} / ${page.total} 字符`), assetButton('下一页', () => select(selected, page.nextOffset), busy || page.nextOffset === null))) : null,
        versions ? h('div', { className: 'sa-section-gap' }, h('div', { className: 'sa-card-sub' }, `版本历史 · ${versions.id}`),
          ...(versions.versions ?? []).map(version => assetButton(`${version.id}@${version.revision}`, () => select(version), busy)),
          ...(versions.errors ?? []).map((item, index) => h('p', { key: index, className: 'sa-muted' }, item.message ?? assetStringify(item)))) : null,
        selected ? h(DependencyView, { rootId, request, kind, reference: selected, onError: fail, onSelect: (nextKind, ref) => { if (nextKind === kind) select(ref); } }) : null),
      toolsOnly ? null : h('section', { className: 'sa-card', 'aria-label': '待批准草稿' },
        h('h3', { className: 'sa-card-sub' }, `待批准草稿 · ${drafts.length}`),
        drafts.length ? null : h('div', { className: 'sa-empty' }, '没有待批准的草稿。'),
        ...drafts.map(draft => h('div', { className: 'sa-row', key: draft.id },
          h('div', { className: 'sa-row-main' }, h('div', { className: 'sa-row-title' }, `${saAssetKindLabel(draft.kind)} · ${draft.assetId}`),
            h('div', { className: 'sa-row-meta' }, `${draft.id} · ${draft.contentHash}`)),
          h('div', { className: 'sa-card-right' }, assetButton('预览', () => openPreview(draft.id), busy)))),
        preview ? h('div', { className: 'sa-section-gap', 'aria-label': '草稿批准预览' },
          h('div', { className: 'sa-card-sub' }, `${saAssetKindLabel(preview.kind)} · ${preview.definition?.id ?? ''}`),
          h('dl', { className: 'sa-kv' }, h('dt', null, '精确内容哈希'), h('dd', null, preview.contentHash)),
          h('p', { role: preview.valid ? 'status' : 'alert', className: preview.valid ? 'sa-muted' : 'sa-alert sa-alert-error' }, preview.valid ? '检查已通过，仍需人工明确批准。' : '草稿无效或存在未解析的契约，无法发布。'),
          preview.base ? h('p', { className: 'sa-muted' }, `基础版本 ${preview.base.id}@${preview.base.revision} · ${preview.base.hash} · ${preview.baseFiles?.available ? '已验证附件清单' : '附件未核实'}`) : null,
          preview.risks?.length ? h('div', { role: 'alert', className: 'sa-alert' }, '请核对敏感变更：', ...preview.risks.map(({ path, type, before, after }, i) => h('div', { key: i }, `${path} · ${{ 'text-rewritten': `原文改写（${before} → ${after} 字）`, 'authority-or-contract': '权限、审核或接口变更', 'removed-field': '字段删除', 'attachment-changed': '新增或替换附件' }[type] ?? type}`))) : null,
          h('div', { className: 'sa-card-sub' }, '定义差异'), h('pre', { className: 'sa-code' }, assetStringify(preview.diff)),
          preview.base ? h('details', null, h('summary', null, `附件差异 · ${preview.fileDiff?.length ?? 0} 项`), h('pre', { className: 'sa-code' }, assetStringify(preview.fileDiff))) : null,
          h('div', { className: 'sa-card-sub' }, '文件 · 字节数与 SHA-256'), h('pre', { className: 'sa-code' }, assetStringify(preview.files)),
          h('div', { className: 'sa-card-sub' }, '检查结果'), h('pre', { className: 'sa-code' }, assetStringify(preview.checks)),
          h('div', { className: 'sa-card-sub' }, '错误与未解析引用'), h('pre', { className: 'sa-code' }, assetStringify({ errors: preview.errors, unresolvedReferences: preview.unresolvedReferences })),
          h('div', { className: 'sa-top-actions' },
            assetButton('批准并发布', approve, busy || !preview.valid),
            assetButton('拒绝 / 丢弃', discard, busy))) : null)));
}

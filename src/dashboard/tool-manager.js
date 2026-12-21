import { h, useEffect, useState } from './react.js';
import { AssetWorkspace } from './asset-workspace.js';

const toolEffectLabels = { read: '读取', 'read-media': '读取媒体', write: '写文件', generate: '生成资产', network: '联网', execute: '执行程序', 'external-write': '修改外部服务' };
function ToolSnippet({ text }) {
  const [message, setMessage] = useState('');
  return h('div', null,
    h('pre', { className: 'sa-code' }, text),
    h('div', { className: 'sa-top-actions' },
      h('button', { type: 'button', className: 'sa-btn', onClick: async () => {
        try { await navigator.clipboard.writeText(text); setMessage('已复制'); }
        catch { setMessage('无法访问剪贴板，请手动复制上方内容'); }
      } }, '复制配置'), h('span', { role: 'status' }, message)));
}
function toolJson(value) {
  const text = JSON.stringify(value, null, 2);
  return h(ToolSnippet, { key: text, text });
}

function HostToolGuide({ entry, effects }) {
  const [selected, setSelected] = useState(entry.effects ?? []);
  return h('details', null,
    h('summary', null, entry.registered ? '查看岗位配置' : '生成配置示例'),
    entry.source !== 'builtin' ? h('div', null,
      h('p', { className: 'sa-muted' }, '先核实提供方和全部副作用，再将条目合并到 Slot Agents 插件配置的 hostTools 数组。删除对应条目可撤销授权。此页不修改配置。'),
      h('div', { className: 'sa-top-actions' }, ...effects.map(effect => h('label', { key: effect },
        h('input', { type: 'checkbox', checked: selected.includes(effect), onChange: event => {
          const checked = event.target.checked;
          setSelected(previous => checked ? [...previous, effect] : previous.filter(item => item !== effect));
        } }), toolEffectLabels[effect] ?? effect))),
      selected.length ? toolJson({ hostTools: [{ name: entry.name, description: entry.description || entry.name, effects: selected }] })
        : h('p', { className: 'sa-muted' }, '请勾选全部适用项，生成插件配置片段。')) : null,
    h('p', null, '模块片段 · 将 worker 替换为目标岗位，合并现有 allow 列表。'),
    toolJson({ positions: { worker: { role: 'Agent', tools: { allow: [entry.name] } } } }));
}

export function HostToolList({ catalog, query, status, effect = '' }) {
  const rows = catalog.entries.filter(entry =>
    (status === 'all' || entry.registered === (status === 'registered')) &&
    (!effect || entry.effects?.includes(effect)) &&
    `${entry.name} ${entry.description ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  return h('div', null,
    !catalog.discoveryAvailable ? h('p', { className: 'sa-alert' }, '无法发现宿主工具，以下仅显示注册策略。') : null,
    h('p', { className: 'sa-muted', role: 'status' }, `匹配 ${rows.length} / ${catalog.entries.length} 项`),
    !rows.length ? h('p', null, '没有匹配的工具，请调整搜索条件或重新发现。') : null,
    ...rows.map(entry => h('div', { key: entry.name, className: 'sa-row sa-tool-item' },
      h('div', { className: 'sa-row-main' },
        h('div', { className: 'sa-top-actions' }, h('strong', null, entry.name),
          h('span', { className: entry.registered ? 'sa-pill sa-pill-green' : 'sa-pill' }, entry.registered ? '已授权' : '未授权'),
          h('span', { className: catalog.discoveryAvailable && !entry.found ? 'sa-pill sa-pill-amber' : 'sa-pill' },
            catalog.discoveryAvailable ? (entry.found ? '已发现' : '未发现') : '发现状态未知')),
        h('p', null, entry.description),
        h('div', { className: 'sa-top-actions sa-muted' }, entry.source === 'builtin' ? '内置策略' : '宿主工具',
          h('span', null, entry.registered ? (entry.readOnly ? '只读可用' : '只读禁用') : null),
          ...(entry.effects ?? []).map(item => h('span', { key: item, className: 'sa-pill sa-pill-blue' }, toolEffectLabels[item] ?? item))),
        h(HostToolGuide, { entry, effects: catalog.effects })))));
}

export function ToolManager({ rootId, request }) {
  const [catalog, setCatalog] = useState(null), [query, setQuery] = useState(''), [status, setStatus] = useState('all');
  const [error, setError] = useState(''), [revision, setRevision] = useState(0);
  const [packages, setPackages] = useState(false);
  const [effect, setEffect] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError(''); setCatalog(null);
    request(`/tool-catalog?${new URLSearchParams({ rootId })}`, undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setCatalog(result); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [rootId, revision]);
  return h('section', { className: 'sa-card sa-tools', 'aria-label': '工具管理' },
    h('style', null, `.sa-tools{padding:16px}.sa-tool-item summary,.sa-package-guide>summary{cursor:pointer;color:var(--sa-blue);font-weight:600;padding:8px 0}
      .sa-tools input[type=search]{flex:1 1 220px}.sa-tools .sa-tool-item{padding:14px 0;border-top:1px solid var(--sa-border);overflow-wrap:anywhere}
      .sa-tool-item strong{font:600 14px monospace}.sa-tool-item p{margin:6px 0;line-height:1.65}
      .sa-tool-item details[open],.sa-package-guide{background:var(--sa-surface-2);padding:8px 12px;border-radius:8px;margin-top:8px}
      .sa-tool-item label{cursor:pointer;padding:5px}.sa-tool-item .sa-pill{font-size:12px}`),
    h('div', { className: 'sa-top-actions' },
      ...['宿主工具', '独立工具包'].map((text, index) => h('button', { key: text, type: 'button', 'aria-pressed': packages === Boolean(index),
        className: packages === Boolean(index) ? 'sa-btn sa-btn-primary' : 'sa-btn', onClick: () => setPackages(Boolean(index)) }, text))),
    packages ? h('div', null,
      h('details', { className: 'sa-package-guide' }, h('summary', null, '如何发布自己的程序工具？'),
        h('p', null, '在插件目录运行以下命令。DIR 是工具包目录，ID 是工具标识，LIBRARY 是工作区资料库。初始化后先编辑程序和定义，审查代码后再发布。'),
        h('pre', { className: 'sa-code' }, 'node scripts/tool.mjs init DIR ID\nnode scripts/tool.mjs validate DIR\nnode scripts/tool.mjs publish DIR LIBRARY --apply')),
      h(AssetWorkspace, { rootId, request, toolsOnly: true }))
      : h('div', null,
        h('p', { className: 'sa-muted' }, '已授权表示插件允许岗位声明此工具，不等于当前岗位可执行。宿主发现仅供参考；实际能力还受岗位、调用、任务与会话权限限制。'),
        h('div', { className: 'sa-workbench-toolbar' },
          h('input', { type: 'search', value: query, 'aria-label': '搜索宿主工具', placeholder: '按工具名或描述搜索', onChange: e => setQuery(e.target.value) }),
          h('select', { value: status, 'aria-label': '工具授权状态', onChange: e => setStatus(e.target.value) },
            h('option', { value: 'all' }, '全部授权状态'), h('option', { value: 'registered' }, '已授权'), h('option', { value: 'candidate' }, '未授权')),
          h('select', { value: effect, 'aria-label': '工具行为', onChange: e => setEffect(e.target.value) },
            h('option', { value: '' }, '全部行为'), ...(catalog?.effects ?? []).map(id => h('option', { key: id, value: id }, toolEffectLabels[id] ?? id))),
          h('button', { className: 'sa-btn', type: 'button', disabled: !query && !effect && status === 'all',
            onClick: () => { setQuery(''); setEffect(''); setStatus('all'); } }, '重置筛选'),
          h('button', { className: 'sa-btn', type: 'button', onClick: () => setRevision(n => n + 1) }, '重新发现')),
        error ? h('p', { className: 'sa-alert sa-alert-error', role: 'alert' }, error) : catalog
          ? h(HostToolList, { key: revision, catalog, query, status, effect }) : h('p', { role: 'status' }, '正在读取工具目录…')));
}

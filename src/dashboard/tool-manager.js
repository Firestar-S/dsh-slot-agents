import { h, useEffect, useState } from './react.js';
import { AssetWorkspace } from './asset-workspace.js';

const toolEffectLabels = { read: '读取', 'read-media': '读取媒体', write: '写文件', generate: '生成资产', network: '联网', execute: '执行程序', 'external-write': '修改外部服务' };
const toolJson = value => h('pre', { className: 'sa-code' }, JSON.stringify(value, null, 2));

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

export function HostToolList({ catalog, query, status }) {
  const rows = catalog.entries.filter(entry =>
    (status === 'all' || entry.registered === (status === 'registered')) &&
    `${entry.name} ${entry.description ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()));
  return h('div', null,
    !catalog.discoveryAvailable ? h('p', { className: 'sa-alert' }, '无法发现宿主工具，以下仅显示注册策略。') : null,
    h('p', { className: 'sa-muted', role: 'status' }, `匹配 ${rows.length} / ${catalog.entries.length} 项`),
    ...rows.map(entry => h('div', { key: entry.name, className: 'sa-row' },
      h('div', { className: 'sa-row-main' },
        h('div', { className: 'sa-row-title' }, entry.name),
        h('div', { className: 'sa-row-meta' }, [entry.source === 'builtin' ? '内置策略' : '宿主工具',
          entry.registered ? '已授权' : '未授权', catalog.discoveryAvailable ? (entry.found ? '已发现' : '未发现') : '未知',
          ...(entry.registered ? [entry.readOnly ? '只读可用' : '只读禁用', ...entry.effects.map(effect => toolEffectLabels[effect] ?? effect)] : [])].join(' · ')),
        h('p', { className: 'sa-muted' }, entry.description),
        h(HostToolGuide, { entry, effects: catalog.effects })))));
}

export function ToolManager({ rootId, request }) {
  const [catalog, setCatalog] = useState(null), [query, setQuery] = useState(''), [status, setStatus] = useState('all');
  const [error, setError] = useState(''), [revision, setRevision] = useState(0);
  const [packages, setPackages] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setError(''); setCatalog(null);
    request(`/tool-catalog?${new URLSearchParams({ rootId })}`, undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setCatalog(result); })
      .catch(err => { if (!controller.signal.aborted) setError(err.message); });
    return () => controller.abort();
  }, [rootId, revision]);
  return h('section', { className: 'sa-card', 'aria-label': '工具管理' },
    h('div', { className: 'sa-top-actions' },
      ...['宿主工具', '独立工具包'].map((text, index) => h('button', { key: text, type: 'button', 'aria-pressed': packages === Boolean(index),
        className: packages === Boolean(index) ? 'sa-btn sa-btn-primary' : 'sa-btn', onClick: () => setPackages(Boolean(index)) }, text))),
    packages ? h('div', null,
      h('details', null, h('summary', null, '如何发布自己的程序工具？'),
        h('p', null, '在插件目录运行以下命令。DIR 是工具包目录，ID 是工具标识，LIBRARY 是工作区资料库。初始化后先编辑程序和定义，审查代码后再发布。'),
        h('pre', { className: 'sa-code' }, 'node scripts/tool.mjs init DIR ID\nnode scripts/tool.mjs validate DIR\nnode scripts/tool.mjs publish DIR LIBRARY --apply')),
      h(AssetWorkspace, { rootId, request, toolsOnly: true }))
      : h('div', null,
        h('p', { className: 'sa-muted' }, '已授权表示插件允许岗位声明此工具，不等于当前岗位可执行。宿主发现仅供参考；实际能力还受岗位、调用、任务与会话权限限制。'),
        h('div', { className: 'sa-workbench-toolbar' },
          h('input', { type: 'search', value: query, 'aria-label': '搜索宿主工具', placeholder: '按工具名或描述搜索', onChange: e => setQuery(e.target.value) }),
          h('select', { value: status, 'aria-label': '工具授权状态', onChange: e => setStatus(e.target.value) },
            h('option', { value: 'all' }, '全部'), h('option', { value: 'registered' }, '已授权'), h('option', { value: 'candidate' }, '未授权')),
          h('button', { className: 'sa-btn', type: 'button', onClick: () => setRevision(n => n + 1) }, '重新发现')),
        error ? h('p', { className: 'sa-alert sa-alert-error', role: 'alert' }, error) : catalog
          ? h(HostToolList, { key: revision, catalog, query, status }) : h('p', { role: 'status' }, '正在读取工具目录…')));
}

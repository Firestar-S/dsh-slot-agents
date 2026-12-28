import { h, useEffect, useRef, useState } from './react.js';
import { saAssetKindLabel } from './zh-cn.js';

const dependencyKinds = ['modules', 'skills', 'documents', 'tools'];
const dependencyText = value => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);
const dependencyStatusLabels = { resolved: '已解析', error: '解析失败' };
const dependencyRelationLabels = { extends: '继承', module: '子模块引用', agent: '代理引用', skills: '技能引用', documents: '文档引用', tools: '工具包引用', default: '端口默认值引用', binding: '子模块输入绑定' };
const dependencyPositionLabel = relation => relation === 'module' || relation === 'binding' ? '子模块别名' : relation === 'tools' ? '工具别名' : '岗位';
const dependencyIssueLabels = {
  'Exact dependency package was not found.': '未找到精确版本的依赖包。',
  'Exact dependency package failed integrity verification.': '精确版本的依赖包未通过完整性校验。',
  'Exact dependency package could not be read or verified.': '无法读取或校验精确版本的依赖包。',
  'An authored dependency cycle was detected.': '定义中存在循环依赖。',
  'An authored dependency is not an exact reference.': '定义中的依赖未引用精确版本。',
  'An authored dependency list is invalid.': '定义中的依赖列表无效。',
  'An authored module dependency map is invalid.': '定义中的模块依赖映射无效。',
  'An authored position map is invalid.': '定义中的岗位映射无效。',
  'An authored position is invalid.': '定义中的岗位无效。',
  'Dependency port type is unavailable.': '无法确定端口类型，请检查子模块的输入声明。',
  'An authored port binding is invalid.': '端口绑定无效，请核对绑定值与端口类型。',
  'Reference has no native catalog kind.': '资产目录不支持此引用类型，无法核实依赖。',
  'An authored port map is invalid.': '定义中的端口映射无效。',
  'An authored port is invalid.': '定义中的端口无效。',
  'An authored interface is invalid.': '定义中的模块接口无效。',
  'An authored binding map is invalid.': '定义中的子模块输入绑定映射无效。',
  'Dependency traversal was truncated by the node or depth limit.': '依赖遍历达到节点数量或深度上限，已截断。',
};
const dependencyLabel = (labels, value) => Object.hasOwn(labels, value) ? labels[value] : dependencyText(value);
const dependencyIssue = issue => Object.hasOwn(dependencyIssueLabels, issue?.message)
  ? `${dependencyIssueLabels[issue.message]} ${dependencyText(issue.key)}${issue.code ? `（${dependencyText(issue.code)}）` : ''}`
  : dependencyText(issue);
const dependencyExact = ref => ref && typeof ref.id === 'string' && ref.id.length > 0 && Number.isSafeInteger(ref.revision) && ref.revision > 0 && typeof ref.hash === 'string' && ref.hash.length > 0;
const dependencyRef = ref => ({ id: ref?.id, revision: ref?.revision, hash: ref?.hash });
const dependencyRevoke = scope => { scope.live = false; scope.epoch++; scope.controller?.abort(); };
const dependencyResult = result => {
  if (!result || result.readOnly !== true || !Array.isArray(result.nodes) || !Array.isArray(result.edges) || !Array.isArray(result.errors) || typeof result.coverage?.complete !== 'boolean') throw new Error('只读依赖响应无效，无法判断覆盖范围或有效性。');
  return result;
};

// This view receives a root-scoped request capability, never a global fetch.
// Data is loaded only by a human click; selecting a node delegates navigation.
export function DependencyView({ rootId, request, kind, reference, onSelect, onError }) {
  const [, dependencySetVersion] = useState(0);
  const dependencyCurrent = useRef(null);
  const dependencyLatest = useRef(null);
  dependencyLatest.current = { request, onSelect, onError };
  const dependencyIdentity = JSON.stringify([rootId, kind, reference?.id, reference?.revision, reference?.hash]);
  if (!dependencyCurrent.current || dependencyCurrent.current.identity !== dependencyIdentity) {
    if (dependencyCurrent.current) dependencyRevoke(dependencyCurrent.current);
    dependencyCurrent.current = { identity: dependencyIdentity, live: true, epoch: 0, controller: null, data: null, loading: false, error: '' };
  }
  const dependencyScope = dependencyCurrent.current;
  const dependencyActive = () => dependencyScope.live && dependencyCurrent.current === dependencyScope;
  const dependencyRefresh = () => { if (dependencyActive()) dependencySetVersion(value => value + 1); };
  useEffect(() => {
    dependencyScope.live = true;
    return () => dependencyRevoke(dependencyScope);
  }, [dependencyScope]);
  const dependencyReady = typeof rootId === 'string' && rootId.length > 0 && dependencyKinds.includes(kind) && dependencyExact(reference);
  const dependencyLoad = async () => {
    if (!dependencyActive() || !dependencyReady || dependencyScope.loading) return;
    const dependencyTicket = ++dependencyScope.epoch;
    const dependencyController = new AbortController();
    dependencyScope.controller = dependencyController;
    dependencyScope.loading = true;
    dependencyScope.error = '';
    dependencyRefresh();
    try {
      const dependencyParams = new URLSearchParams({ rootId, kind, ...dependencyRef(reference) });
      const dependencyData = dependencyResult(await dependencyLatest.current.request(`/asset-dependencies?${dependencyParams}`, undefined, dependencyController.signal));
      if (dependencyActive() && dependencyTicket === dependencyScope.epoch) dependencyScope.data = dependencyData;
    } catch (dependencyError) {
      if (dependencyActive() && dependencyTicket === dependencyScope.epoch) {
        const dependencyFailure = new Error(typeof dependencyError?.message === 'string' ? dependencyError.message : dependencyText(dependencyError));
        dependencyScope.error = dependencyFailure.message;
        dependencyLatest.current.onError?.(dependencyFailure);
      }
    } finally {
      if (dependencyActive() && dependencyTicket === dependencyScope.epoch) { dependencyScope.loading = false; dependencyScope.controller = null; dependencyRefresh(); }
    }
  };
  const dependencyData = dependencyScope.data;
  return h('section', { className: 'sa-card sa-dependency-view', 'aria-label': '资产依赖' },
    h('h3', null, '资产依赖 · 只读'),
    h('p', { className: 'sa-muted' }, '依赖表示定义中的引用，不代表授权或执行顺序。此处不会执行或发布资产，也不会自动递归获取节点。'),
    h('p', null, `${saAssetKindLabel(kind)} · ${dependencyText(reference?.id)}@${dependencyText(reference?.revision)} · ${dependencyText(reference?.hash)}`),
    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', disabled: !dependencyReady || dependencyScope.loading, onClick: dependencyLoad }, '加载依赖'),
    !dependencyReady ? h('p', { role: 'status' }, '请选择一个资产的精确版本引用以查看依赖。') : null,
    dependencyScope.loading ? h('p', { role: 'status' }, '正在加载依赖…') : null,
    dependencyScope.error ? h('p', { role: 'alert' }, dependencyScope.error) : null,
    dependencyData ? h('div', { role: 'region', 'aria-label': '依赖结构', tabIndex: 0, style: { overflow: 'auto', maxHeight: '36rem' } },
      h('p', { role: 'status' }, dependencyData.coverage.complete === true && !dependencyData.coverage.truncated ? '依赖覆盖完整，但不代表依赖有效或已获授权。' : '依赖覆盖不完整。达到上限、引用缺失或遍历截断时，不能断定相关依赖有效或不存在。'),
      dependencyData.coverage.truncated ? h('p', { role: 'alert' }, '依赖遍历已截断。') : null,
      h('h4', null, '错误 / 上限 / 循环依赖'),
      dependencyData.errors.length ? h('ul', null, ...dependencyData.errors.map((dependencyError, dependencyIndex) => h('li', { key: dependencyIndex, role: 'alert' }, dependencyIssue(dependencyError)))) : h('p', null, '未报告依赖错误，但不保证依赖有效。'),
      h('h4', null, '节点'),
      dependencyData.nodes.length ? h('ul', null, ...dependencyData.nodes.map((dependencyNode, dependencyIndex) => {
        const dependencySelectable = dependencyKinds.includes(dependencyNode?.kind) && dependencyExact(dependencyNode?.ref);
        return h('li', { key: dependencyIndex },
          h('button', { type: 'button', disabled: !dependencySelectable, 'aria-label': `查看依赖 ${dependencyText(dependencyNode?.key)}`, onClick: () => { if (dependencyActive() && dependencySelectable) dependencyLatest.current.onSelect?.(dependencyNode.kind, dependencyRef(dependencyNode.ref)); } }, dependencyText(dependencyNode?.title ?? dependencyNode?.key)),
          h('span', null, ` · 键：${dependencyText(dependencyNode?.key)} · ${saAssetKindLabel(dependencyNode?.kind)} · ${dependencyText(dependencyNode?.ref?.id)}@${dependencyText(dependencyNode?.ref?.revision)} · ${dependencyText(dependencyNode?.ref?.hash)} · 状态：${dependencyLabel(dependencyStatusLabels, dependencyNode?.status) || '未知（未校验）'}`));
      })) : h('p', null, '未返回依赖节点。'),
      h('h4', null, '引用关系（来源 → 目标，不代表执行顺序）'),
      dependencyData.edges.length ? h('ul', null, ...dependencyData.edges.map((dependencyEdge, dependencyIndex) => h('li', { key: dependencyIndex }, `${dependencyText(dependencyEdge?.from)} → ${dependencyText(dependencyEdge?.to)} · 关系：${dependencyLabel(dependencyRelationLabels, dependencyEdge?.relation)}${dependencyEdge?.position !== undefined ? ` · ${dependencyPositionLabel(dependencyEdge.relation)}：${dependencyText(dependencyEdge.position)}` : ''}`))) : h('p', null, '未返回依赖关系。')) : null);
}

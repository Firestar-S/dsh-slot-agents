import { h, useEffect, useRef, useState } from './react.js';
import { saPermissionLabel } from './zh-cn.js';

const permissionRef = ({ id, revision, hash }) => ({ id, revision, hash });
const permissionMatches = (ref, selected) => ref?.id === selected.id && ref.revision === selected.revision && ref.hash === selected.hash;
const permissionTools = row => row.tools.join('、') || '无';
const permissionDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

// A version preview and the workspace-wide list are deliberately independent:
// revocation must still work if a published module can no longer be resolved.
export async function readPositionPermissions(request, rootId, reference, signal) {
  const query = new URLSearchParams({ rootId, ...(reference ? permissionRef(reference) : {}) });
  const data = await request(`/position-permissions?${query}`, undefined, signal);
  const rows = reference ? data?.positions : data?.grants;
  if (typeof data?.workspace !== 'string' || !data.workspace || !Array.isArray(rows) || rows.some(row =>
    !row?.moduleRef?.id || !Number.isSafeInteger(row.moduleRef.revision) || !permissionDigest(row.moduleRef.hash) ||
    !permissionDigest(row.key) || !permissionDigest(row.definitionHash) || !row.position || !row.preset ||
    !Array.isArray(row.tools) || row.tools.some(tool => typeof tool !== 'string') ||
    (row.workspace !== undefined && row.workspace !== data.workspace) ||
    (reference && !permissionMatches(row.moduleRef, reference)))) throw new Error('岗位权限信息与当前选择不符，请刷新后重试。');
  return { workspace: data.workspace, rootMode: data.rootMode, rows };
}

function permissionAction(row, reference) {
  if (!row.key) return null;
  if (!reference || row.granted === true) return 'revoke';
  if (!row.error && row.granted === false && row.needsGrant === true && ['workspace-write', 'danger-full-access'].includes(row.preset)) return 'grant';
  return null;
}

export async function changePositionPermission({ request, rootId, reference, snapshot, row, current, host = globalThis.window }) {
  if (!current()) return false;
  const action = permissionAction(row, reference);
  if (!action || !snapshot.rows.includes(row) || (reference && !permissionMatches(row.moduleRef, reference))) {
    throw new Error('岗位权限已变化，请刷新后重试。');
  }
  if (typeof host?.confirm !== 'function') throw new Error('更改岗位授权需要人工确认对话框。');
  const ref = row.moduleRef;
  const prompt = [
    action === 'grant' ? '允许并记住这项岗位权限？' : '撤销这项岗位授权？',
    `工作区：${snapshot.workspace}`, `模块：${ref.id}@${ref.revision} · 岗位：${row.position}`,
    `权限：${saPermissionLabel(row.preset)}（${row.preset}）`,
    action === 'grant' ? '适用于本工作区当前及今后所有使用此模块版本和岗位的会话与实例，不限于本次任务或某条命令。执行时不逐次询问。' : '',
    action === 'grant' && row.preset === 'danger-full-access' ? '完全访问不受文件沙箱限制，可能读写工作区外的文件或执行任意命令。' : '',
    '撤销只移除额外授权，不降低根会话已有权限。撤销不会停止正在执行的操作。', `声明工具：${permissionTools(row)}`, `版本哈希：${ref.hash}`, `定义哈希：${row.definitionHash}`,
  ].filter(Boolean).join('\n');
  if (host.confirm(prompt) !== true || !current()) return false;
  const body = { rootId, ...(action === 'grant' ? permissionRef(ref) : {}), key: row.key, confirm: action };
  const result = await request(`/position-${action}`, body);
  if (result?.ok !== true) throw new Error('未确认授权变更结果，请刷新核对。');
  return true;
}

export function PositionPermissionRows({ reference, rows, change, busy }) {
  if (!rows.length) return h('p', { className: 'sa-muted' }, reference ? '此版本没有明确申请权限的岗位。如需单独设置，请在 Agent 岗位声明 permissions.preset 并发布新版本。' : '本工作区没有已记住的岗位授权。');
  return rows.map(row => {
    const action = permissionAction(row, reference);
    const target = `${row.moduleRef.id}@${row.moduleRef.revision} · ${row.position}`;
    const status = action === 'revoke' ? '已记住' : action === 'grant' ? '需授权' : row.error || row.needsGrant !== false ? '不可授权' : '无需额外授权';
    const label = action === 'grant' ? '允许并记住' : '撤销';
    return h('div', { key: row.key || row.position, className: 'sa-row' },
      h('div', { className: 'sa-row-main' },
        h('div', { className: 'sa-row-title' }, reference ? row.position : target),
        h('div', { className: 'sa-row-meta' }, `${saPermissionLabel(row.preset)} · ${status}`),
        h('div', { className: 'sa-row-meta' }, `声明工具：${permissionTools(row)}`),
        row.error ? h('div', { role: 'alert', className: 'sa-alert sa-alert-error' }, row.error) : null,
        h('details', { className: 'sa-row-meta' }, h('summary', null, '核对指纹'),
          h('div', null, `版本：${row.moduleRef.hash}`), h('div', null, `定义：${row.definitionHash}`))),
      action ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', disabled: busy, 'aria-label': `${label}：${target}`,
        onClick: () => change(row) }, label) : null);
  });
}

export function PositionPermissions({ rootId, request, reference, grantRevision, onChanged }) {
  const [refresh, setRefresh] = useState(0);
  const [state, setState] = useState(null);
  const active = useRef(null);
  const identity = JSON.stringify([rootId, reference, grantRevision, refresh]);
  // Use a fresh scope even for A → B → A; neither an old response nor a
  // retained click handler should regain authority on the second A.
  if (active.current?.identity !== identity) active.current = { identity };
  const scope = active.current;
  const current = () => active.current === scope && scope.live;
  useEffect(() => {
    const controller = new AbortController();
    scope.live = true;
    readPositionPermissions(request, rootId, reference, controller.signal).then(snapshot => {
      if (current() && !controller.signal.aborted) setState({ scope, snapshot });
    }).catch(error => {
      if (current() && !controller.signal.aborted) setState({ scope, error: error.message });
    });
    return () => { scope.live = false; controller.abort(); };
  }, [scope]);
  const { snapshot, error, saving } = state?.scope === scope ? state : {};
  const change = async row => {
    if (!current() || scope.locked) return;
    scope.locked = true;
    setState({ scope, snapshot, saving: true });
    try {
      if (await changePositionPermission({ rootId, request, reference, snapshot, row, current })) {
        onChanged(`${permissionAction(row, reference) === 'grant' ? '已记住' : '已撤销'}：${row.moduleRef.id}@${row.moduleRef.revision} · ${row.position}`);
      } else if (current()) { scope.locked = false; setState({ scope, snapshot }); }
    } catch (err) {
      if (current()) setState({ scope, error: err.message });
    }
  };
  const title = reference ? '岗位权限' : '本工作区已记住的岗位授权';
  const busy = saving || (!snapshot && !error);
  return h('section', { className: 'sa-section-gap', 'aria-label': title, 'aria-busy': busy, style: { overflowWrap: 'anywhere' } },
    h('div', { className: 'sa-top-actions' }, h('strong', null, title),
      h('button', { type: 'button', className: 'sa-btn sa-btn-sm', disabled: busy, onClick: () => setRefresh(value => value + 1) }, '刷新权限')),
    busy ? h('div', { role: 'status', className: 'sa-muted' }, saving ? '正在更新授权…' : '正在读取岗位权限…') : null,
    error ? h('p', { role: 'alert', className: 'sa-alert sa-alert-error' }, error) : null,
    snapshot ? h('div', null,
      h('div', { className: 'sa-muted' }, reference ? `根会话：${saPermissionLabel(snapshot.rootMode)}` : `工作区：${snapshot.workspace}`),
      reference ? null : h('div', { className: 'sa-muted' }, '如需授权，请在模块目录中点「查看」，进入精确版本的「岗位权限」。'),
      h(PositionPermissionRows, { reference, rows: snapshot.rows, change, busy })) : null);
}

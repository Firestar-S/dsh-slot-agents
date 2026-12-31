import { h } from './react.js';
import { DELIVERY_PENDING } from '../core/taxonomy.js';
import { instanceForest, contextLabel, canResolve, sessionStateTone } from './workbench-model.js';
import { saStatusLabel, saRoleLabel, saDeliveryPurposeLabel, saSessionStateLabel } from './zh-cn.js';
import { ContextMeter, StatusPill } from './overview.js';

const workbenchRequestTypes = { help: '求助', clarification: '澄清', approval: '审批', escalation: '上报' };
const roleTone = { Coordinator: 'violet', Supervisor: 'blue', Reviewer: 'amber', Provisioner: 'teal', Agent: 'green', Clerk: 'gray' };
// A client artifact may reach the GUI before the server plugin reloads. Keep a
// conservative derived state so a new client against the old projection does not
// render every live member as unknown.
const memberStateOf = member => member.sessionState
  ?? (member.live === false || member.historical === true ? 'offline'
    : member.busy === true ? 'working'
      : member.busy === false && member.available === true ? 'ready'
        : 'unknown');
// Retired/historical role sessions are audit references, not project members.
export const memberVisible = member => memberStateOf(member) !== 'offline';
export const memberRoleAndPosition = member => {
  const role = member?.role == null ? '未知角色' : saRoleLabel(member.role);
  const position = typeof member?.position === 'string' ? member.position.trim() : '';
  if (!position) return role;
  return position.toLowerCase() === String(member.role ?? '').toLowerCase() ? role : `${role} · ${position}`;
};
export const memberDisplayName = member => {
  const custom = typeof member?.displayName === 'string' ? member.displayName.trim() : '';
  return custom || memberRoleAndPosition(member);
};
export const workbenchRequestTypeLabel = value => value == null ? '请求' : Object.hasOwn(workbenchRequestTypes, value) ? workbenchRequestTypes[value] : String(value);
export function MemberCards({ sessions, openSession, onRenameMember }) {
  const visible = sessions.filter(memberVisible);
  if (!visible.length) return null;
  return h('div', { className: 'sa-members' }, ...visible.map(member => {
    const state = memberStateOf(member);
    const label = memberDisplayName(member), roleAndPosition = memberRoleAndPosition(member);
    const custom = label !== roleAndPosition;
    const warning = member.repeatedFailure;
    return h('article', { className: 'sa-member', key: member.id, 'data-tone': roleTone[member.role] ?? 'gray',
      title: member.id ? `${label}${custom ? ` · ${roleAndPosition}` : ''} (${member.id}) · ${member.stateReason || '角色会话'} · 双击打开对应对话` : (member.stateReason || '角色会话不可用'),
      onDoubleClick: event => { if (member.id && !event?.target?.closest?.('button')) openSession?.(member.id); } },
      h('div', { className: 'sa-member-head' },
        h('strong', null, label),
        StatusPill({ tone: sessionStateTone(state), label: saSessionStateLabel(state) })),
      h('div', { className: 'sa-member-meta' }, [custom ? roleAndPosition : null, member.stateReason || '状态原因不可用'].filter(Boolean).join(' · ')),
      warning ? h('div', { className: 'sa-member-meta' }, warning.period === 1
        ? `${warning.tool} 同参数、同一错误连续出现至少 ${warning.repeats} 次。仅提醒，未暂停。`
        : `相同的 ${warning.period} 步失败序列已重复至少 ${warning.repeats} 次，最近工具：${warning.tool}。仅提醒，未暂停。`) : null,
      member.contextUsage ? ContextMeter({ usage: member.contextUsage }) : h('div', { className: 'sa-muted' }, contextLabel(member.contextUsage)),
      member.id && typeof openSession === 'function' ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm',
        'aria-label': `查看对话：${label}`, onClick: () => openSession(member.id) }, '查看对话') : null,
      member.role === 'Agent' && typeof onRenameMember === 'function'
        ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: event => { event?.stopPropagation?.(); onRenameMember(member); } }, '改名')
        : null);
  }));
}
export function OrganizationTree({ instances, sessions, renderInstance, openSession, onRenameMember }) {
  // Retired groups stay in the record for audit/recall, but they are not live
  // teams. Keep them out of the live tree (a retired child used to render under
  // its active parent, one row per failed attempt) and collect every one of them
  // in a single collapsed section.
  const retiredItems = instances.filter(instance => instance.status === 'retired');
  const retired = new Set(retiredItems.map(instance => instance.id));
  const visibleSessions = sessions.filter(member => memberVisible(member)
    && (!member.instanceId || !retired.has(member.instanceId)));
  const branch = node => {
    const members = visibleSessions.filter(member => member.instanceId === node.item.id);
    const warned = members.filter(member => member.repeatedFailure).length;
    return h('details', { key: node.item.id, open: true, className: 'sa-org-branch' },
      h('summary', null, node.item.alias ?? node.item.id,
        warned ? StatusPill({ tone: 'amber', label: `工具重复失败 · ${warned} 人` }) : null),
      renderInstance(node.item),
      MemberCards({ sessions: members, openSession, onRenameMember }),
      ...node.children.map(branch));
  };
  const forest = instanceForest(instances.filter(instance => instance.status !== 'retired'));
  return h('div', { className: 'sa-organization' },
    MemberCards({ sessions: visibleSessions.filter(member => !member.instanceId), openSession, onRenameMember }),
    ...forest.map(branch),
    retiredItems.length ? h('details', { className: 'sa-org-retired-group' },
      h('summary', null, `已退役项目组 · ${retiredItems.length}`),
      ...retiredItems.map(item => h('div', { key: item.id, className: 'sa-org-retired-row' }, renderInstance(item)))) : null);
}
export function CallToolbar({ query, status, mode, statuses, onQuery, onStatus, onMode }) {
  return h('div', { className: 'sa-workbench-toolbar' },
    h('input', { type: 'search', 'aria-label': '搜索调用', placeholder: '搜索调用、目标或实例', value: query, onChange: event => onQuery(event.target.value) }),
    h('select', { 'aria-label': '调用状态', value: status, onChange: event => onStatus(event.target.value) },
      ...['all', ...statuses].map(value => h('option', { key: value, value }, value === 'all' ? '全部' : saStatusLabel(value)))),
    query || status !== 'all' ? h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: () => { onQuery(''); onStatus('all'); } }, '清除筛选') : null,
    ...['list', 'board'].map(value => h('button', { key: value, type: 'button', className: 'sa-btn sa-btn-sm', 'aria-pressed': mode === value, onClick: () => onMode(value) }, value === 'list' ? '列表视图' : '看板视图')));
}
export function CallCollection({ calls, mode, renderCall }) {
  if (!calls.length) return h('div', { className: 'sa-empty' }, '没有匹配的调用。');
  if (mode !== 'board') return h('div', null, ...calls.map(renderCall));
  return h('div', { className: 'sa-call-board' }, ...[...new Set(calls.map(call => call.status))].map(status => h('section', { key: status, className: 'sa-call-column', 'aria-label': `调用状态：${saStatusLabel(status)}` },
    h('h3', null, saStatusLabel(status)), ...calls.filter(call => call.status === status).map(renderCall))));
}
export function RequestInbox({ state, rootId, busy, disabled, resolve }) {
  const actionable = item => canResolve(item, rootId, state.calls, state.sessions);
  const requests = (state.requests ?? []).filter(item => item.status === 'open').sort((a, b) => Number(actionable(b)) - Number(actionable(a)));
  const names = new Map((state.sessions ?? []).map(s => [s.id, memberDisplayName(s)]));
  const caption = id => id === rootId ? '你' : names.get(id) || id || '未知岗位';
  return h('div', null, requests.length ? null : h('p', { className: 'sa-muted' }, '没有待处理请求。'),
    ...requests.map(item => h('article', { className: 'sa-row sa-request-row', key: item.id },
      h('div', { className: 'sa-row-main' },
        h('div', { className: 'sa-row-title' }, `${item.planRevision ? '申请追加一次计划修订' : workbenchRequestTypeLabel(item.type)} · ${item.reason ?? item.id}`),
        item.planRevision ? h('div', { className: 'sa-row-meta' }, `调用 ${item.assignment?.callId ?? '未知'} · 工作项 ${item.planRevision.taskId} · 已用 ${item.planRevision.atRevision} 次。approve 仅追加一次；reject 将取消该调用。`) : null,
        h('div', { className: 'sa-row-meta', title: `${item.id} · ${item.from} → ${item.to}` },
          `${caption(item.from)} → ${caption(item.to)}`, item.to !== rootId ? ' · 只读：此请求发给所属负责人'
            : disabled ? ' · 团队暂停或禁用，暂不能答复' : !actionable(item) ? ' · 当前无法答复，请刷新核对岗位和调用状态' : ''),
        item.options?.length ? h('details', { className: 'sa-request-options' },
          h('summary', null, '查看可选决定'),
          h('pre', { className: 'sa-code' }, JSON.stringify(item.options, null, 2))) : null),
      h('button', { type: 'button', className: 'sa-btn sa-btn-sm', disabled: busy || disabled || !actionable(item), onClick: () => resolve(item) }, '处理请求'))));
}
export function HandoffSummary({ state }) {
  const deliveries = state.deliveries ?? [], supervision = state.supervision ?? [];
  const pending = deliveries.filter(item => DELIVERY_PENDING.has(item.state));
  const exceptional = (state.calls ?? []).filter(item => ['failed', 'indeterminate', 'cancel-requested'].includes(item.status));
  const paused = new Set((state.calls ?? []).filter(call => call.status === 'paused').map(call => call.id));
  return h('div', null,
    h('p', { className: 'sa-muted' }, `待交接 ${pending.length} · 未确认 ${deliveries.filter(item => item.state === 'unconfirmed').length} · 异常 ${exceptional.length} · 受监督 ${supervision.length} · 疑似停滞 ${supervision.filter(item => item.stall && !paused.has(item.callId)).length}`),
    ...pending.map(item => h('div', { className: 'sa-row', key: item.id }, `${saDeliveryPurposeLabel(item.purpose)} · ${saStatusLabel(item.state)} · ${item.id}${item.callId ? ` · ${item.callId}` : ''}`)),
    ...exceptional.map(item => h('div', { className: 'sa-row', key: item.id }, `${item.id} · ${saStatusLabel(item.status)} · ${item.objective ?? ''}`)),
    ...supervision.map((item, index) => h('div', { className: 'sa-row', key: item.callId ?? index }, `${item.callId ?? item.id ?? '调用'} · ${paused.has(item.callId) ? '已暂停' : item.stall ? '疑似停滞，待复核' : '监测中'}${item.status ? ` · ${saStatusLabel(item.status)}` : ''}`)));
}
export const WORKBENCH_STYLE = `
.slot-module-dashboard .sa-shell{container-type:inline-size}
.slot-module-dashboard :is(.sa-task-board,.sa-board,.sa-organization,.sa-tools,.sa-asset-workspace,.sa-request-row,.sa-call,.sa-fold){min-width:0;overflow-wrap:anywhere}
.slot-module-dashboard .sa-task-lane[data-lane=recent]{grid-column:1/-1;min-height:0}
.slot-module-dashboard .sa-task-lane[data-lane=recent] .sa-task-lane-body{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));align-items:start}
.slot-module-dashboard .sa-topic{min-width:0}
.slot-module-dashboard .sa-topic-title{font-weight:600;font-size:13px;overflow-wrap:anywhere;margin:0 2px 6px}
.slot-module-dashboard .sa-topic-more>summary{cursor:pointer;padding:6px 2px;font-size:12px;color:var(--sa-muted)}
.slot-module-dashboard .sa-topic-more .sa-task-card+.sa-task-card{margin-top:6px}
.slot-module-dashboard :is(.sa-task-meta,.sa-call-meta,.sa-call-hint,.sa-member-meta,.sa-context,.sa-call-note,.sa-instance-note,.sa-lane-empty,.sa-task-id,.sa-call-id){font-size:12px;color:var(--sa-muted)}
.slot-module-dashboard :is(.sa-task-title,.sa-call-title,.sa-task-lane-title,.sa-member-head strong){font-size:13px;line-height:1.5}
.slot-module-dashboard .sa-task-note{font-size:12px}
.slot-module-dashboard :is(.sa-call-advanced,.sa-instance-advanced,.sa-request-options)>summary{font-size:12px;color:var(--sa-muted);padding-block:4px}
.slot-module-dashboard :is(.sa-call,.sa-task-card,.sa-instance,.sa-member,.sa-tools,.sa-asset-workspace,.sa-workbench-toolbar,.sa-request-row) .sa-btn{min-height:28px;font-size:12px;white-space:normal;line-height:1.4;max-width:100%}
.slot-module-dashboard .sa-members{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,230px),1fr))}
.slot-module-dashboard .sa-member{width:auto;min-width:0}
.slot-module-dashboard .sa-member-head{flex-wrap:wrap}
.slot-module-dashboard .sa-member-head strong{white-space:normal}
.slot-module-dashboard .sa-member button+button{margin-left:6px}
.slot-module-dashboard .sa-context{flex-wrap:wrap}
.slot-module-dashboard .sa-workbench-toolbar{min-width:0;max-width:100%;align-items:center}
.slot-module-dashboard .sa-workbench-toolbar input{flex:1 1 160px}
.slot-module-dashboard .sa-workbench-toolbar :is(input,select){max-width:100%;min-height:32px;font-size:13px}
.slot-module-dashboard .sa-workbench-toolbar [aria-pressed=true]{background:var(--sa-blue);color:var(--sa-surface)}
.slot-module-dashboard .sa-request-row{display:flex;flex-direction:column;align-items:flex-start;gap:8px}
.slot-module-dashboard .sa-request-row .sa-row-main{width:100%}
.slot-module-dashboard :is(.sa-tools,.sa-asset-workspace,.sa-request-row) :is(.sa-code,.sa-row-main,.sa-card-right,.sa-pill,.sa-pager){max-width:100%;min-width:0;white-space:normal;flex-wrap:wrap}
.slot-module-dashboard :is(.sa-tools,.sa-asset-workspace,.sa-request-row) .sa-code{white-space:pre-wrap}
.slot-module-dashboard :is(.sa-asset-workspace,.sa-fold) .sa-row{flex-wrap:wrap}
.slot-module-dashboard .sa-asset-workspace .sa-row-main{flex:1 1 165px}
.slot-module-dashboard .sa-fold :is(.sa-card-head,.sa-card-right){flex-wrap:wrap;max-width:100%;min-width:0}
.slot-module-dashboard .sa-board{grid-template-columns:repeat(auto-fit,minmax(min(100%,215px),1fr))}
@container (max-width:920px){
  .slot-module-dashboard .sa-grid{grid-template-columns:minmax(0,1fr)}
  .slot-module-dashboard .sa-grid:has(.sa-request-row) aside{order:-1}
}
@container (max-width:620px){
  .slot-module-dashboard .sa-task-board{grid-template-columns:minmax(0,1fr)}
  .slot-module-dashboard :is(.sa-asset-workspace,.sa-tools,.sa-asset-workspace .sa-card,.sa-fold,.sa-grid .sa-card){padding-inline:8px}
  .slot-module-dashboard .sa-org-branch{padding-left:5px}
  .slot-module-dashboard .sa-org-branch .sa-org-branch .sa-org-branch{padding-left:0;border-left:0}
  .slot-module-dashboard .sa-workbench-toolbar input[type=search]{flex-basis:100%}
  .slot-module-dashboard .sa-fold>summary{flex-wrap:wrap}
}
.sa-request-options{margin-top:4px}.sa-request-options>summary{cursor:pointer;font-size:10.5px;color:#7b858f}.sa-workbench-toolbar{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:12px}.sa-workbench-toolbar input,.sa-workbench-toolbar select{min-width:0;border:1px solid var(--sa-border);border-radius:6px;padding:6px;background:var(--sa-surface);color:var(--sa-text)}.sa-org-branch{border-left:2px solid var(--sa-border);padding-left:12px;margin:10px 0}.sa-org-branch summary{cursor:pointer;font-weight:600}.sa-org-retired-group{border:1px dashed var(--sa-border-strong);border-radius:8px;padding:6px 10px;margin:10px 0;background:var(--sa-surface-2)}.sa-org-retired-group>summary{cursor:pointer;font-weight:700;color:var(--sa-muted)}.sa-org-retired-group .sa-org-branch{margin-left:4px}.sa-members{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0}.sa-member{cursor:pointer}.sa-member button{margin-top:6px}.sa-call-board{display:flex;overflow:auto;gap:10px}.sa-call-column{min-width:240px;flex:1;background:var(--sa-surface-2);padding:10px;border-radius:8px}.sa-call-column .sa-row{display:block}.sa-call-column .sa-card-right{margin-top:8px;flex-wrap:wrap}`;

import { h } from './react.js';
import { CALL_TERMINAL } from '../core/taxonomy.js';
import { StatusPill, shortId, Legend, CallBoard } from './overview.js';
import { CallToolbar, CallCollection } from './workbench.js';
import { callPhase, callPhaseMeta, owned, canPause, canResume } from './workbench-model.js';
import { saStatusLabel } from './zh-cn.js';

/** Internal call detail board. Every call-level control is an explicit override. */
export function CallPanel({ card, calls, filteredCalls, instances, rootId, busy, workDisabled, newWorkDisabled, paused,
  query, callStatus, callMode, setQuery, setCallStatus, setCallMode,
  action, read, openDossier, recover, inspectAndContinue, cancelForReview, button, succeededCount, acceptedCount }) {
  const renderCall = item => {
    const phase = callPhaseMeta(item), phaseKey = callPhase(item);
    const instance = instances.find(value => value.id === item.instanceId);
    const terminal = CALL_TERMINAL.has(item.status);
    const accepting = item.status === 'succeeded' && item.acceptance === 'pending';
    const canInspectContinue = owned(item, rootId) && terminal;
    const hint = accepting ? null
      : {
        queued: '排队中，等待当前调用完成；可新建项目组并行',
        working: '团队推进中，无需操作',
        reviewing: '独立审阅中，无需操作',
        paused: '已暂停；恢复属于故障处置，通常交给 Coordinator',
        cancelling: '正在取消，等待收敛',
        failed: '内部调用失败，通常由 Coordinator 处置',
        uncertain: '结果不确定，通常由 Coordinator 处置',
        rejected: '输出已被拒绝，通常由 Coordinator 处置',
        done: '已完成，无需操作',
        cancelled: '已取消，无需操作',
      }[phaseKey];
    const advancedActions = [
      item.status === 'queued' ? button('新建项目组并行', () => action('promote_queued_call', { callId: item.id, reason: '从调用明细新建项目组并行' }),
        busy || newWorkDisabled || !owned(item, rootId), 'sm') : null,
      canInspectContinue ? button('检查并继续', () => inspectAndContinue(item), busy || newWorkDisabled, 'sm') : null,
      item.status === 'validating' ? button('审阅期间取消', () => cancelForReview(item), busy || workDisabled || !owned(item, rootId), 'sm') : null,
      !terminal ? button('取消调用', () => cancelForReview(item), busy || workDisabled || !owned(item, rootId), 'sm warn') : null,
      canPause(item, rootId) ? button('暂停调用', () => action('pause_call', { callId: item.id }), busy || workDisabled, 'sm') : null,
      canResume(item, rootId) ? button('恢复调用', () => action('resume_call', { callId: item.id }), busy || workDisabled, 'sm') : null,
      paused && !terminal ? button('按结果不确定放弃', () => recover('abandon-call', item.id), busy || !owned(item, rootId), 'sm warn') : null,
    ].filter(Boolean);
    return h('article', { key: item.id, className: 'sa-call', 'data-phase': phaseKey, 'data-tone': phase.tone },
      h('div', { className: 'sa-call-head' },
        StatusPill({ tone: phase.tone, label: phase.label }),
        item.stall ? StatusPill({ tone: 'red', label: '停滞' }) : null,
        item.parentCallId ? h('span', { className: 'sa-tag' }, '嵌套') : null,
        h('span', { className: 'sa-call-id sa-mono', title: item.id }, shortId(item.id))),
      h('div', { className: 'sa-call-title', title: item.objective || '' }, item.objective || '未命名调用'),
      h('div', { className: 'sa-call-meta' },
        h('span', null, instance ? instance.alias || instance.id : '实例未知'),
        item.status === 'queued' && item.queuePosition ? h('span', { className: 'sa-call-queue' }, `队列第 ${item.queuePosition} 位`) : null,
        h('span', null, `输出：${saStatusLabel(item.acceptance)}`),
        owned(item, rootId) ? null : h('span', null, '只读')),
      h('div', { className: 'sa-call-decisions' }, hint ? h('span', { className: 'sa-call-hint' }, hint) : null),
      h('div', { className: 'sa-call-links' },
        button('查看输出与证据', () => read('call', { callId: item.id }), busy, 'sm'),
        button('任务档案', () => openDossier({ callId: item.id }), busy, 'sm')),
      advancedActions.length ? h('details', { className: 'sa-call-advanced' },
        h('summary', null, '高级操作'),
        h('p', { className: 'sa-call-note' }, '调用由 Coordinator 与模块团队推进；仅在故障处置或明确需要人工覆盖时使用。'),
        h('div', { className: 'sa-call-actions' }, ...advancedActions)) : null,
      item.status === 'succeeded' && item.acceptance === 'accepted' ? h('div', { className: 'sa-call-note' }, '输出已接受，调用完成。') : null);
  };
  return card({ icon: 'board', title: '内部调用明细', sub: `${calls.length} 次调用 · ${succeededCount} 次成功 · ${acceptedCount} 份输出已接受 · 仅供排查`,
    right: CallToolbar({ query, status: callStatus, mode: callMode, statuses: [...new Set(calls.map(item => item.status))],
      onQuery: setQuery, onStatus: setCallStatus, onMode: setCallMode }),
    children: h('div', null,
      calls.length ? Legend() : null,
      calls.length ? (callMode === 'list'
        ? CallCollection({ calls: filteredCalls, mode: 'list', renderCall })
        : CallBoard({ calls: filteredCalls, renderCall }))
        : h('div', { className: 'sa-empty' }, '还没有调用。Coordinator 派发调用后，这里显示内部调用明细。')) });
}

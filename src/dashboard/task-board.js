import { h, useState } from './react.js';
import { StatusPill, shortId } from './overview.js';
import { TASK_PHASES, taskSummary, taskConfirmable, taskArchivable, taskPaused, taskCancelled, taskWorkspace, searchTaskHistory } from './workbench-model.js';

const LANES = [
  { id: 'attention', title: '需要处理 / 异常', tone: 'amber', empty: '暂无需要处理的工作' },
  { id: 'working', title: '进行中', tone: 'blue', empty: '没有进行中的工作' },
  { id: 'recent', title: '最近工作', tone: 'gray', empty: '暂无近期记录' },
];

function PreviewPath({ path }) {
  const [message, setMessage] = useState('');
  const copy = async () => {
    try { await navigator.clipboard.writeText(path); setMessage('已复制'); }
    catch { setMessage('复制失败，请手动选择路径复制'); }
  };
  return h('div', { className: 'sa-task-actions', onClick: event => event.stopPropagation(), onKeyDown: event => event.stopPropagation() },
    h('code', { style: { overflowWrap: 'anywhere', userSelect: 'text' } }, path),
    h('button', { type: 'button', className: 'sa-btn sa-btn-sm', onClick: copy }, '复制预览路径'),
    h('span', { role: 'status' }, message));
}

/** Only display is grouped. All actions address an individual task. */
export function TaskBoard({ activeTasks, calls, instances, state, busy, archiveTask, openDossier, button, preference,
  workspace = taskWorkspace(activeTasks, calls), showHistory, toggleHistory, historyQuery = '', onQuery, limit = 20, onMore }) {
  const renderTask = ({ task, phase, anomaly, own, label, time }) => {
    const meta = TASK_PHASES[phase] ?? TASK_PHASES.working;
    const stats = taskSummary(task, own), snapshot = { ...state, calls: own };
    const confirmable = taskConfirmable(task, snapshot), archivable = taskArchivable(task, snapshot);
    const paused = taskPaused(task), cancelled = taskCancelled(task);
    const taskIds = new Set(task.callIds ?? []);
    const unresolved = state.paused && (state.deliveries ?? []).some(d => taskIds.has(d.callId) && ['sent', 'unconfirmed'].includes(d.state));
    const retrying = !state.paused && (state.issues ?? []).some(i => i.kind === 'retry' && taskIds.has(i.callId));
    const held = !cancelled && !paused && stats.running + stats.queued > 0 && state.paused;
    let report, preview;
    for (const call of own) {
      if (call.parentCallId || !taskIds.has(call.id) || !call.delivery) continue;
      const candidate = call.delivery.preview;
      if (candidate && (!preview || candidate.at >= preview.at)) preview = candidate;
      if (call.status === 'succeeded' && (!report || (call.finishedAt ?? 0) >= (report.finishedAt ?? 0))) report = call;
    }
    const delivery = report?.delivery;
    const teams = (task.instanceIds ?? []).map(id => instances.find(instance => instance.id === id)?.alias ?? shortId(id)).filter(Boolean);
    const openTask = () => openDossier({ taskId: task.id });
    return h('article', {
      key: task.id, className: 'sa-task-card', 'data-tone': meta.tone, role: 'button', tabIndex: 0,
      'aria-label': `任务详情：${label || task.id}`, title: '打开任务详情', onClick: openTask,
      onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openTask(); } },
    },
      h('div', { className: 'sa-task-card-head' },
        StatusPill(held ? { tone: 'amber', label: unresolved ? '结果待核实' : '等待团队恢复' }
          : retrying && !paused && !cancelled ? { tone: 'amber', label: '模型重试中' } : { tone: meta.tone, label: meta.label }),
        anomaly ? StatusPill({ tone: 'red', label: '内部异常' }) : task.attention && !paused ? StatusPill({ tone: 'amber', label: '需关注' }) : null,
        task.pinned ? StatusPill({ tone: 'violet', label: '已固定' }) : null,
        h('span', { className: 'sa-task-id sa-mono', title: task.id }, shortId(task.id))),
      h('div', { className: 'sa-task-title', title: label || '' }, label || (task.provisional ? '新任务（尚未派发）' : '任务（无模块调用）')),
      h('div', { className: 'sa-task-meta' },
        time ? h('span', null, new Date(time).toLocaleString()) : null,
        stats.total ? h('span', null, `${stats.total} 次内部调用`) : null,
        stats.queued ? h('span', null, `${stats.queued} 排队`) : null,
        stats.running ? h('span', null, `${stats.running} 未结束`) : null,
        stats.succeeded ? h('span', null, `${stats.succeeded} 成功`) : null,
        stats.failed ? h('span', null, `${stats.failed} 异常`) : null,
        teams.length ? h('span', null, `团队：${teams.join('、')}`) : null),
      held ? h('div', { className: 'sa-task-note' }, unresolved ? '请先核对已有成果，再到顶部「待处理事项」决定下一步。' : '团队已暂停调度，请查看顶部待处理事项。') : null,
      paused ? h('div', { className: 'sa-task-note' }, `已暂停：在途调用可能继续，${(task.heldCallIds ?? []).length} 个排队调用挂起。`) : null,
      cancelled ? h('div', { className: 'sa-task-note' }, '已中止：在途调用需要单独处理，收敛后可归档。') : null,
      anomaly ? h('div', { className: 'sa-task-note' }, '调用失败、被拒绝或结果不确定，请查看详情。') : null,
      preview ? h('div', { className: 'sa-preview', style: { marginTop: 6, overflowWrap: 'anywhere', fontSize: 12, lineHeight: 1.5 } },
        h('strong', null, `阶段预览 ${preview.version}（非定稿）`), ` · ${preview.summary}`,
        h(PreviewPath, { key: preview.path, path: preview.path }),
        preview.verificationGap ? h('div', { className: 'sa-task-note' }, `预览核验说明：${preview.verificationGap}`) : null) : null,
      delivery?.summary ? h('div', { className: 'sa-task-meta' }, `最近报告 · ${shortId(report.id)}：${delivery.summary}`) : null,
      delivery?.artifacts?.length ? h('div', { className: 'sa-task-meta' }, `成果引用：${delivery.artifacts.join('、')}`) : null,
      delivery?.verificationGap ? h('div', { className: 'sa-task-note' }, `核验说明：${delivery.verificationGap}`) : null,
      delivery?.nextAction ? h('div', { className: 'sa-task-meta' }, `后续建议（非授权）：${delivery.nextAction}`) : null,
      h('div', { className: 'sa-task-actions', onClick: event => event.stopPropagation(), onKeyDown: event => event.stopPropagation() },
        button('任务详情', openTask, busy, 'sm'),
        preference && !task.provisional ? button(task.pinned ? '取消固定' : '固定', () => preference(task.id, { pinned: !task.pinned }), busy, 'sm') : null,
        confirmable ? button('验收并归档（可选）', () => archiveTask(task.id), busy, 'sm')
          : (paused || cancelled) && archivable ? button(cancelled ? '归档已中止任务' : '归档任务', () => archiveTask(task.id), busy, 'sm') : null));
  };
  const renderTopic = topic => {
    const [first, ...others] = topic.entries;
    return h('div', { key: topic.id, className: 'sa-topic', 'data-topic': topic.id },
      others.length || first.task.id !== topic.id ? h('div', { className: 'sa-topic-title', title: topic.label },
        topic.label, h('span', { className: 'sa-muted' }, ` · ${topic.entries.length} 项工作`)) : null,
      renderTask(first),
      others.length ? h('details', { className: 'sa-topic-more' },
        h('summary', null, `同话题另有 ${others.length} 项工作`,
          others.some(item => item.lane === 'attention') ? '（含需关注事项）' : '',
          others.some(item => item.lane === 'working') ? `（含 ${others.filter(item => item.lane === 'working').length} 项进行中）` : ''),
        others.map(renderTask)) : null);
  };
  const board = h('div', { className: 'sa-task-board' }, ...LANES.map(lane => {
    const list = workspace.lanes[lane.id];
    return h('section', { key: lane.id, className: 'sa-task-lane', 'data-lane': lane.id, 'aria-label': `任务分组：${lane.title}` },
      h('div', { className: 'sa-task-lane-head' },
        h('i', { className: `sa-lane-dot sa-dot-${lane.tone}`, 'aria-hidden': 'true' }),
        h('span', { className: 'sa-task-lane-title' }, lane.title),
        h('span', { className: 'sa-task-lane-count' }, String(list.length))),
      h('div', { className: 'sa-task-lane-body' }, list.length ? list.map(renderTopic) : h('div', { className: 'sa-lane-empty' }, lane.empty)));
  }));
  if (!toggleHistory) return board;
  const results = showHistory ? searchTaskHistory(workspace, historyQuery) : [];
  return h('div', null, h('section', { 'aria-label': '任务历史' },
    button(showHistory ? '收起搜索' : `搜索所有工作 · 历史 ${workspace.history.length} 条`, toggleHistory, false, 'sm'),
    showHistory ? h('div', null,
      h('div', { className: 'sa-workbench-toolbar sa-section-gap' },
        h('input', { type: 'search', autoFocus: true, value: historyQuery, onChange: event => onQuery(event.target.value),
          'aria-label': '搜索所有工作', placeholder: '搜索所有工作：话题、标题、目标、成果或 ID' }),
        h('span', { className: 'sa-muted', role: 'status' }, `${results.length} 条记录${historyQuery.trim() ? '' : ' · 默认只列休眠和归档工作'}`)),
      results.length ? results.slice(0, limit).map(task => {
        const { label, time } = workspace.byTask.get(task.id);
        const status = task.state === 'archived' ? '已归档 · 只读' : task.memory === 'cold' ? '休眠' : '当前看板';
        return h('div', { key: task.id, className: 'sa-row' },
          h('div', { className: 'sa-row-main' },
            h('div', { className: 'sa-row-title' }, label || task.id),
            h('div', { className: 'sa-row-meta', title: task.id }, [status, time && new Date(time).toLocaleString(), shortId(task.id)].filter(Boolean).join(' · '))),
          button('任务详情', () => openDossier({ taskId: task.id }), busy, 'sm'));
      }) : h('p', { className: 'sa-muted' }, historyQuery.trim() ? '没有匹配的记录' : '暂无休眠或归档的工作'),
      results.length > limit ? button('显示更多记录', onMore, false, 'sm') : null) : null), h('div', { className: 'sa-section-gap' }, board));
}

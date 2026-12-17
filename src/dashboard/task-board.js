import { h } from './react.js';
import { StatusPill, shortId } from './overview.js';
import { TASK_PHASES, taskPhase, taskSummary, taskHasAnomaly, taskConfirmable, taskArchivable, taskConfirmBlockers, taskPaused, taskCancelled, taskLabel } from './workbench-model.js';

const LANES = [
  { id: 'working', title: '进行中 / 已暂停', tone: 'blue', empty: '没有进行中的任务' },
  { id: 'confirm', title: '等待你确认', tone: 'amber', empty: '没有等待确认的任务' },
  { id: 'cancelled', title: '已中止 · 待归档', tone: 'gray', empty: '没有已中止的任务' },
];

/** Task-first board. Calls remain internal evidence; only the task is confirmed. */
export function TaskBoard({ activeTasks, calls, instances, state, busy, archiveTask, openDossier, button }) {
  const renderTask = task => {
    const phase = taskPhase(task, calls), meta = TASK_PHASES[phase] ?? TASK_PHASES.working;
    const stats = taskSummary(task, calls), anomaly = taskHasAnomaly(task, calls);
    const confirmable = taskConfirmable(task, state), archivable = taskArchivable(task, state);
    const blockers = taskConfirmBlockers(task, state), paused = taskPaused(task), cancelled = taskCancelled(task);
    const label = taskLabel(task, calls);
    const teams = (task.instanceIds ?? []).map(id => instances.find(instance => instance.id === id)?.alias ?? shortId(id)).filter(Boolean);
    const openTask = () => openDossier({ taskId: task.id });
    return h('article', {
      key: task.id, className: 'sa-task-card', 'data-tone': meta.tone, role: 'button', tabIndex: 0,
      'aria-label': `任务详情：${label || task.id}`, title: '打开任务详情', onClick: openTask,
      onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openTask(); } },
    },
      h('div', { className: 'sa-task-card-head' },
        StatusPill({ tone: meta.tone, label: meta.label }),
        anomaly ? StatusPill({ tone: 'red', label: '内部异常' }) : null,
        task.provisional ? StatusPill({ tone: 'gray', label: '待派发' }) : null,
        h('span', { className: 'sa-task-id sa-mono', title: task.id }, shortId(task.id))),
      h('div', { className: 'sa-task-title', title: label || '' }, label || (task.provisional ? '新任务（尚未派发）' : '任务（无模块调用）')),
      h('div', { className: 'sa-task-meta' },
        h('span', null, `${stats.total} 次内部调用`),
        stats.queued ? h('span', null, `${stats.queued} 排队`) : null,
        stats.running ? h('span', null, `${stats.running} 进行中`) : null,
        stats.succeeded ? h('span', null, `${stats.succeeded} 成功`) : null,
        stats.failed ? h('span', null, `${stats.failed} 异常`) : null,
        stats.awaiting ? h('span', null, `${stats.awaiting} 份输出待接受`) : null,
        teams.length ? h('span', null, `团队：${teams.join('、')}`) : null),
      paused ? h('div', { className: 'sa-task-note' }, `已暂停：在途调用继续，${(task.heldCallIds ?? []).length} 个排队调用挂起。`) : null,
      cancelled ? h('div', { className: 'sa-task-note' }, '已中止：在途调用需要单独处理，收敛后可归档。') : null,
      phase === 'confirm' && !confirmable ? h('div', { className: 'sa-task-note' }, `等待内部收敛：${blockers.join('；') || '服务端仍有未落定记录，归档时会说明'}`) : null,
      anomaly ? h('div', { className: 'sa-task-note' }, '内部调用有失败或拒绝；确认前建议先查看任务详情。') : null,
      h('div', { className: 'sa-task-actions', onClick: event => event.stopPropagation(), onKeyDown: event => event.stopPropagation() },
        confirmable ? button('确认完成', () => archiveTask(task.id), busy, 'primary')
          : phase === 'confirm' ? button('确认完成', () => archiveTask(task.id), true, 'sm')
            : (paused || cancelled) && archivable ? button(cancelled ? '归档已中止任务' : '归档任务', () => archiveTask(task.id), busy, 'sm') : null,
        button('任务详情', openTask, busy, 'sm')));
  };
  return h('div', { className: 'sa-task-board' }, ...LANES.map(lane => {
    const list = activeTasks.filter(task => (TASK_PHASES[taskPhase(task, calls)]?.lane ?? 'working') === lane.id);
    return h('section', { key: lane.id, className: 'sa-task-lane', 'data-lane': lane.id, 'aria-label': `任务分组：${lane.title}` },
      h('div', { className: 'sa-task-lane-head' },
        h('i', { className: `sa-lane-dot sa-dot-${lane.tone}`, 'aria-hidden': 'true' }),
        h('span', { className: 'sa-task-lane-title' }, lane.title),
        h('span', { className: 'sa-task-lane-count' }, String(list.length))),
      h('div', { className: 'sa-task-lane-body' }, list.length ? list.map(renderTask) : h('div', { className: 'sa-lane-empty' }, lane.empty)));
  }));
}

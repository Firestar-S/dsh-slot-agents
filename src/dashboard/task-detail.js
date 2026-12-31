import { h, useEffect, useRef, useState } from './react.js';
import { TaskDossier } from './dossier.js';
import { StatusPill, shortId } from './overview.js';
import { saStatusLabel } from './zh-cn.js';
import { taskLabel, taskPhase, taskSummary, taskArchivable, taskPaused, taskCancelled, TASK_PHASES } from './workbench-model.js';

// Human-only task reader. The conversation is a read-only projection of exact
// Host turns; the raw dossier stays behind an explicit fold and is never sent
// back to a model. There is deliberately no follow-up composer here: a normal
// user message starts a new task unless the Coordinator binds it before dispatch.
export const TASK_DETAIL_STYLE = [
  '.sa-task-detail{display:flex;flex-direction:column;gap:12px;min-width:0}',
  '.sa-detail-head{display:flex;align-items:flex-start;gap:12px;flex-wrap:wrap;padding:14px 16px;border:1px solid var(--sa-border);border-radius:12px;background:linear-gradient(180deg,#fbfcff,#fff)}',
  '.sa-detail-heading{min-width:0;flex:1}',
  '.sa-detail-title{font-size:16px;font-weight:700;line-height:1.35;overflow-wrap:anywhere;margin:0}',
  '.sa-detail-meta{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:6px;font-size:10.5px;color:var(--sa-muted);overflow-wrap:anywhere}',
  '.sa-detail-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
  '.sa-detail-note{margin-top:8px;font-size:10.5px;color:var(--sa-muted);line-height:1.5}',
  '.sa-control-error{margin:8px 0 0;padding:7px 10px;border:1px solid #ffc9c9;border-radius:8px;background:#fff1f1;color:#8c1d1d;font-size:10.5px}',
  '.sa-control-notice{margin:8px 0 0;padding:7px 10px;border:1px solid #b7e4c7;border-radius:8px;background:#f0fff5;color:#176c32;font-size:10.5px}',
  '.sa-control-preview{margin-top:10px;border:1px solid #f0d48a;border-radius:10px;background:#fffdf5;padding:10px 12px}',
  '.sa-control-preview h4{margin:0 0 5px;font-size:12px}',
  '.sa-control-preview p{margin:3px 0;font-size:10.5px;color:#6b4a00;line-height:1.5}',
  '.sa-control-list{display:flex;flex-direction:column;gap:3px;margin:6px 0;font-size:10px;color:var(--sa-muted);max-height:140px;overflow:auto}',
  '.sa-control-preview .sa-detail-actions{margin-top:8px}',
  '.sa-detail-counts{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:6px;margin-top:10px}',
  '.sa-detail-count{border:1px solid var(--sa-border);border-radius:8px;background:var(--sa-surface-2);padding:6px 8px;min-width:0}',
  '.sa-detail-count b{display:block;font-size:14px;line-height:1.2;font-variant-numeric:tabular-nums}',
  '.sa-detail-count span{display:block;font-size:9.5px;color:var(--sa-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
  '.sa-conversation{border:1px solid var(--sa-border);border-radius:12px;background:var(--sa-surface);min-width:0}',
  '.sa-conv-toolbar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:9px 12px;border-bottom:1px solid var(--sa-border);background:var(--sa-surface-2);border-radius:12px 12px 0 0}',
  '.sa-conv-title{font-size:12px;font-weight:700;margin-right:auto}',
  '.sa-conv-page{font-size:10.5px;color:var(--sa-muted);font-variant-numeric:tabular-nums}',
  '.sa-conv-body{padding:12px;display:flex;flex-direction:column;gap:9px;min-width:0;width:100%;max-width:980px;margin:0 auto}',
  '.sa-conv-turn{border:1px solid var(--sa-border);border-radius:9px;background:#fff;min-width:0;overflow:hidden}',
  '.sa-conv-turn-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:7px 10px;border-bottom:1px dashed var(--sa-border);background:#fbfcfe;font-size:10px;color:var(--sa-muted)}',
  '.sa-conv-msg{padding:9px 11px;border-top:1px dashed var(--sa-border);min-width:0}',
  '.sa-conv-msg:first-of-type{border-top:0}',
  '.sa-conv-msg[data-role=user]{background:#f7fbff}',
  '.sa-conv-msg[data-role=coordinator]{background:#fff}',
  '.sa-conv-msg[data-role=system]{background:#fafafa}',
  '.sa-conv-msg-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;font-size:10px;color:var(--sa-muted)}',
  '.sa-conv-role{font-size:10px;font-weight:700;color:#3b4652}',
  '.sa-conv-tag{font-size:9px;font-weight:600;border-radius:999px;padding:1px 6px;background:#eef2f6;color:#5d6873;white-space:nowrap}',
  '.sa-conv-text{white-space:pre-wrap;overflow-wrap:anywhere;font-size:12.5px;line-height:1.7;color:var(--sa-text);max-width:82ch}',
  '.sa-conv-empty{padding:16px 12px;text-align:center;color:var(--sa-muted);font-size:12px}',
  '.sa-conv-gap{margin:0 12px 10px;padding:8px 10px;border:1px solid #f0d48a;border-radius:8px;background:#fff8e6;color:#6b4a00;font-size:11px}',
  '.sa-conv-gap details{margin-top:5px}',
  '.sa-conv-gap summary{cursor:pointer;font-size:10.5px}',
  '.sa-conv-errors{margin:0 12px 10px;padding:8px 10px;border:1px solid #ffc9c9;border-radius:8px;background:#fff1f1;color:#8c1d1d;font-size:10.5px;line-height:1.5}',
  '.sa-conv-errors ul{margin:4px 0 0;padding-left:18px}',
  '.sa-conv-warning{margin:0 12px 10px;padding:7px 10px;border:1px solid #f0d48a;border-radius:8px;background:#fff8e6;color:#6b4a00;font-size:10.5px}',
  '.sa-raw-dossier{margin-top:2px}',
  '.sa-raw-card{border:1px solid var(--sa-border);border-radius:10px;background:var(--sa-surface-2);padding:10px 12px}',
  '.sa-raw-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}',
  '.sa-raw-heading{min-width:0;flex:1}',
  '.sa-raw-title{font-size:12px;font-weight:700;margin:0}',
  '.sa-raw-sub{font-size:10.5px;color:var(--sa-muted);margin-top:2px;line-height:1.45}',
  '.sa-task-picker{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--sa-border);border-radius:10px;background:var(--sa-surface-2);margin-bottom:10px}',
  '.sa-picker-group{display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0}',
  '.sa-picker-label{font-size:10px;font-weight:700;color:var(--sa-muted);min-width:64px}',
  '.sa-picker-group .sa-btn{max-width:280px;overflow:hidden;text-overflow:ellipsis}',
  '.sa-picker-calls{border-top:1px dashed var(--sa-border);padding-top:7px}',
  '.sa-picker-calls summary{cursor:pointer;font-size:10.5px;color:var(--sa-muted);list-style:none}',
  '.sa-picker-calls summary::-webkit-details-marker{display:none}',
  '.sa-picker-calls summary::before{content:"▸ "}',
  '.sa-picker-calls[open] summary::before{content:"▾ "}',
  '@media(max-width:720px){.sa-detail-counts{grid-template-columns:repeat(2,minmax(0,1fr))}}',
].join('');

const tdTime = value => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    try { return new Date(value).toLocaleString('zh-CN', { hour12: false }); } catch { return String(value); }
  }
  return typeof value === 'string' && value ? value : '—';
};
const tdId = value => value == null ? '—' : String(value);
const tdSourceLabel = value => ({
  user: '你', 'agent-message': '代理消息', 'slot-agents': '系统通知', scheduled: '计划任务',
  model: '模型', assistant: '助手', unknown: '来源未知',
}[value] ?? String(value ?? '来源未知'));
const tdErrorLabels = {
  MIXED_TASK_TURN_EXCLUDED: '该回合涉及多个任务，未归入本任务',
  TURN_NOT_ENDED: '回合尚未结束',
  NO_EXACT_TURN_ASSOCIATIONS: '没有精确关联的回合',
  HOST_HISTORY_UNAVAILABLE: '宿主历史不可用',
  ROOT_CWD_UNAVAILABLE: '根会话工作目录不可用',
  EVENT_MISSING: '事件缺失', HISTORY_READ_FAILED: '读取历史失败',
  EVENT_TEXT_TRUNCATED: '事件文本已截断', TURN_BUDGET_EXCEEDED: '超过回合数上限',
  EVENT_BUDGET_EXCEEDED: '超过事件读取限额', INVALID_EVENT_SEQUENCE: '事件序号无效',
  HISTORY_IDENTITY_MISMATCH: '历史标识不匹配', HISTORY_CWD_MISMATCH: '历史工作目录不匹配',
  TURN_INDEX_UNAVAILABLE: '回合索引不可用',
};
const tdErrorLabel = error => tdErrorLabels[error?.code] ?? (error?.code ? String(error.code) : '未知读取错误');
const tdButton = (text, onClick, disabled = false, tone = 'sm') => h('button', {
  type: 'button', onClick, disabled,
  className: ['sa-btn', ...tone.split(' ').filter(Boolean).map(name => `sa-btn-${name}`)].join(' '),
}, text);
const tdScalar = value => value === null || typeof value === 'string' || typeof value === 'number' && Number.isFinite(value);
const tdValidItem = item => item && tdScalar(item.seq) && typeof item.type === 'string' &&
  (item.sourceKind === undefined || typeof item.sourceKind === 'string') &&
  typeof item.text === 'string' && (item.time === null || tdScalar(item.time));
const tdValidReport = report => report && Number.isSafeInteger(report.index) && report.index >= 0 &&
  (report.turnId === null || tdScalar(report.turnId)) &&
  (report.ended === null || typeof report.ended === 'boolean') &&
  (report.endedAt === null || tdScalar(report.endedAt)) &&
  Array.isArray(report.triggers) && report.triggers.every(tdValidItem) &&
  Array.isArray(report.replies) && report.replies.every(tdValidItem) &&
  (report.toolsAfterLastReply === null || typeof report.toolsAfterLastReply === 'boolean') &&
  report.coverage && typeof report.coverage.complete === 'boolean' && Array.isArray(report.coverage.errors);

export function TaskConversation({ rootId, taskId, request, onError, onOpenSession }) {
  const [, refresh] = useState(0);
  const sessionRef = useRef(null);
  const key = JSON.stringify([rootId, taskId]);
  if (!sessionRef.current || sessionRef.current.key !== key) {
    if (sessionRef.current) sessionRef.current.active = false;
    sessionRef.current = { key, request, active: true, data: null, loading: false, error: '', read: 0, offset: 0, totalTurns: 0, gaps: [] };
  }
  const session = sessionRef.current;
  session.request = request;
  session.onError = onError;
  const alive = () => session.active && sessionRef.current === session;
  const notify = () => { if (alive()) refresh(value => value + 1); };
  const fail = error => {
    if (!alive()) return;
    session.error = error?.message ?? String(error); notify();
    if (typeof session.onError === 'function') session.onError(error);
  };
  const load = async (mode = 'latest') => {
    if (!alive() || session.loading) return;
    const token = ++session.read;
    session.loading = true; session.error = ''; notify();
    try {
      if (typeof rootId !== 'string' || !rootId.trim()) throw new Error('请先选择根会话。');
      if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('请先选择用户任务。');
      if (typeof session.request !== 'function') throw new Error('任务回合读取接口不可用。');
      const params = new URLSearchParams({ rootId, taskId, limit: '1' });
      if (mode === 'latest') params.set('latest', '1');
      else params.set('offset', String(Math.max(0, Number(mode) || 0)));
      const result = await session.request(`/task-reports?${params}`);
      if (!alive() || token !== session.read) return;
      if (result?.error) throw new Error(typeof result.error === 'string' ? result.error : '读取任务回合失败。');
      if (result?.taskId !== taskId || !Array.isArray(result.reports) || !Number.isSafeInteger(result.offset) ||
          !Number.isSafeInteger(result.totalTurns) || result.totalTurns < 0 || !Array.isArray(result.gaps) ||
          !result.gaps.every(gap => Number.isSafeInteger(gap?.index) && gap.index >= 0) ||
          !result.coverage || typeof result.coverage.complete !== 'boolean' || !Array.isArray(result.coverage.errors) ||
          result.reports.length > 1 || result.reports.some(report => !tdValidReport(report))) throw new Error('任务回合响应的标识或格式不匹配。');
      session.data = result;
      session.offset = result.offset;
      session.totalTurns = result.totalTurns;
      session.gaps = result.gaps;
    } catch (error) { if (alive() && token === session.read) fail(error); }
    finally { if (alive() && token === session.read) { session.loading = false; notify(); } }
  };
  useEffect(() => {
    session.active = true;
    void load('latest');
    return () => { session.active = false; session.read++; };
  }, [session]);

  const data = session.data;
  const report = data?.reports?.[0] ?? null;
  const offset = data?.offset ?? 0;
  const total = data?.totalTurns ?? 0;
  const gaps = data?.gaps ?? [];
  const hasOlder = offset > 0;
  const hasNewer = report ? offset + 1 < total : offset < total;
  const atLatest = !hasNewer;
  const coverage = data?.coverage;
  const pageLabel = !data ? '正在读取…' : report ? `第 ${offset + 1} / ${total} 个单任务回合` : total ? `共 ${total} 个单任务回合` : '暂无单任务回合';
  const newerGap = report && gaps.some(gap => gap.index > report.index);
  const humanTriggers = report ? report.triggers.filter(item => item.sourceKind === 'user') : [];
  const otherTriggers = report ? report.triggers.filter(item => item.sourceKind !== 'user') : [];
  const errors = [...(coverage?.errors ?? []), ...(report?.coverage?.errors ?? [])];
  const uniqueErrors = [...new Map(errors.filter(error => error?.code !== 'MIXED_TASK_TURN_EXCLUDED')
    .map(error => [JSON.stringify(error), error])).values()];
  const pageReadable = Boolean(data && report && uniqueErrors.length === 0 && report.coverage?.complete === true && gaps.length === 0);
  const message = (item, role, index) => h('div', { key: `${role}:${item.seq}:${index}`, className: 'sa-conv-msg', 'data-role': role },
    h('div', { className: 'sa-conv-msg-head' },
      h('span', { className: 'sa-conv-role' }, role === 'user' ? '你' : role === 'coordinator' ? 'Coordinator' : tdSourceLabel(item.sourceKind)),
      item.sourceKind && role === 'coordinator' ? h('span', { className: 'sa-conv-tag' }, tdSourceLabel(item.sourceKind)) : null,
      h('span', { className: 'sa-conv-tag' }, `#${tdId(item.seq)}`),
      h('span', { className: 'sa-conv-time' }, tdTime(item.time))),
    h('div', { className: 'sa-conv-text' }, item.text || '（空文本）'));
  const gapBlock = gaps.length ? h('div', { className: 'sa-conv-gap' },
    h('div', null, `另有 ${gaps.length} 个回合涉及多项任务，未归入本任务，不能当作本任务的对话。`),
    newerGap ? h('div', null, '其中包含比当前页更新的回合；更近的回复可能不在本视图里。') : null,
    h('details', null, h('summary', null, '查看未归入的回合'),
      ...gaps.map(gap => h('div', { key: `${gap.index}:${tdId(gap.turnId)}` },
        `回合 ${tdId(gap.turnId)} · ${tdTime(gap.at)} · ${tdErrorLabel({ code: gap.reason })}`)))) : null;
  const errorBlock = uniqueErrors.length ? h('div', { className: 'sa-conv-errors' },
    h('div', null, '读取覆盖不完整；以下问题不会被猜测补齐：'),
    h('ul', null, ...uniqueErrors.map((error, index) => h('li', { key: `${error.code}:${error.seq ?? ''}:${index}` },
      `${tdErrorLabel(error)}${error.seq === undefined ? '' : ` · #${error.seq}`}${error.turnId === undefined ? '' : ` · 回合 ${tdId(error.turnId)}`}`)))) : null;
  const note = h('p', { className: 'sa-muted', style: { margin: '0', fontSize: '10.5px' } },
    '仅显示精确归入本任务的单任务回合；混合回合已排除。原文是不受信任的纯文本，不会发送给模型。');
  return h('section', { className: 'sa-conversation', 'aria-label': '任务回合对话', 'aria-busy': session.loading ? 'true' : 'false' },
    h('div', { className: 'sa-conv-toolbar' },
      h('div', { className: 'sa-conv-title' }, '任务回合对话 · 只读'),
      data ? StatusPill({ tone: !report ? 'gray' : pageReadable ? 'green' : 'amber', label: !report ? '无回合' : pageReadable ? '本页读取正常' : gaps.length ? '有未归入回合' : '本页存在读取问题' }) : null,
      h('span', { className: 'sa-conv-page' }, pageLabel),
      tdButton('更早', () => load(offset - 1), session.loading || !hasOlder),
      tdButton('更新', () => load(offset + 1), session.loading || !hasNewer),
      tdButton('最新', () => load('latest'), session.loading || atLatest),
      tdButton('刷新', () => load(report ? offset : 'latest'), session.loading),
      onOpenSession ? tdButton('打开主会话', () => onOpenSession(), false, 'sm primary') : null),
    session.error ? h('p', { className: 'sa-conv-errors', role: 'alert' }, session.error) : null,
    !data && !session.error ? h('div', { className: 'sa-conv-empty' }, '正在读取任务回合…') : null,
    data && !report ? h('div', { className: 'sa-conv-body' },
      h('div', { className: 'sa-conv-empty' },
        total ? '当前分页位置没有可显示的回合。' : '没有可归入本任务的单任务回合。可能是任务刚创建、尚未产生记录，或相关回合涉及多个任务。'),
      gapBlock, errorBlock, note) : null,
    report ? h('div', { className: 'sa-conv-body' },
      h('article', { className: 'sa-conv-turn' },
        h('div', { className: 'sa-conv-turn-head' },
          h('span', { className: 'sa-conv-role' }, `回合 ${tdId(report.turnId)}`),
          h('span', { className: 'sa-conv-tag' }, report.ended === true ? '已结束' : report.ended === false ? '进行中' : '结束状态未知'),
          h('span', null, tdTime(report.endedAt)),
          report.coverage?.complete === true ? null : h('span', { className: 'sa-conv-tag' }, '回合读取不完整')),
        humanTriggers.length ? humanTriggers.map((item, index) => message(item, 'user', index)) : h('div', { className: 'sa-conv-empty' }, '本回合没有真人触发。'),
        otherTriggers.length ? h('details', { className: 'sa-conv-msg', 'data-role': 'system' },
          h('summary', { className: 'sa-conv-role' }, `系统 / 代理消息（${otherTriggers.length}）`),
          otherTriggers.map((item, index) => message(item, 'system', index))) : null,
        report.replies.length ? report.replies.map((item, index) => message(item, 'coordinator', index))
          : h('div', { className: 'sa-conv-empty' }, '本回合没有 Coordinator 文字回复。'),
        report.toolsAfterLastReply === true ? h('div', { className: 'sa-conv-warning' }, '最后一条文字回复之后仍有工具活动；这不一定是最终答复。') : null,
        report.toolsAfterLastReply === null ? h('div', { className: 'sa-conv-warning' }, '无法判断最后一条回复之后是否还有工具活动；请结合原始档案核对。') : null),
      gapBlock, errorBlock, note) : null);
}

export function TaskDetail({ rootId, task, calls = [], deliveries = [], requests = [], request, onError, onOpenSession, onChanged, onArchive,
  topics = [], preference, preferenceBusy = false }) {
  const [rawOpen, setRawOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [controlError, setControlError] = useState('');
  const [notice, setNotice] = useState('');
  const [cancelPreview, setCancelPreview] = useState(null);
  const [mergeTarget, setMergeTarget] = useState('');
  if (!task) return h('div', { className: 'sa-empty' }, '请选择一个用户任务。');
  const taskId = task.id;
  const topicId = task.topicId || taskId;
  const topic = topics.find(item => item.id === topicId);
  const destinations = topics.filter(item => item.id !== topicId && item.id !== taskId && !item.provisional);
  const target = destinations.find(item => item.id === mergeTarget);
  const archived = task.state === 'archived';
  const cancelled = taskCancelled(task);
  const paused = taskPaused(task);
  const phase = taskPhase(task, calls);
  const meta = TASK_PHASES[phase] ?? TASK_PHASES.working;
  const stats = taskSummary(task, calls);
  const held = Array.isArray(task.heldCallIds) ? task.heldCallIds.length : 0;
  const label = taskLabel(task, calls) || '未命名任务';
  const archivable = taskArchivable(task, { calls, deliveries, requests });
  const archiveFromDetail = archivable && ['confirm', 'paused', 'cancelled'].includes(phase);
  const archiveLabel = phase === 'confirm' ? '确认完成并归档' : cancelled ? '归档已中止任务' : '归档任务';
  const runControl = async fn => {
    if (busy) return;
    setBusy(true); setControlError(''); setNotice('');
    try { await fn(); }
    catch (error) { setControlError(error?.message ?? String(error)); if (typeof onError === 'function') onError(error); }
    finally { setBusy(false); }
  };
  const changed = async () => { if (typeof onChanged === 'function') await onChanged(); };
  const pause = () => runControl(async () => {
    await request('/task-pause', { rootId, taskId, reason: '用户在任务详情暂停' });
    setNotice('已暂停：在途调用继续，未启动的排队调用已挂起。');
    await changed();
  });
  const resume = () => runControl(async () => {
    await request('/task-resume', { rootId, taskId });
    setNotice('已恢复：挂起的排队调用会按队列继续。');
    await changed();
  });
  const openCancel = () => runControl(async () => {
    const value = await request(`/task-cancel-preview?${new URLSearchParams({ rootId, taskId })}`);
    if (value?.taskId !== taskId || !/^[a-f0-9]{64}$/.test(value.fingerprint ?? '')) throw new Error('中止预览与任务不匹配');
    setCancelPreview(value);
  });
  const confirmCancel = () => {
    const preview = cancelPreview;
    if (!preview || busy) return;
    const confirm = globalThis.window?.confirm ?? globalThis.confirm;
    if (typeof confirm !== 'function') { setControlError('中止任务需要可用的人工确认对话框'); return; }
    const cancelable = preview.cancelable?.length ?? 0, shared = preview.shared?.length ?? 0, inFlight = preview.inFlight?.length ?? 0;
    const text = `确认中止任务 ${taskId} 吗？\n将取消 ${cancelable} 个未启动的排队调用；保留 ${shared} 个与其他活动任务共享的调用；${inFlight} 个在途调用不会自动取消，需要之后单独处理。\n中止不承诺回滚外部效果。\n预览指纹：${preview.fingerprint}`;
    if (!confirm.call(globalThis.window ?? globalThis, text)) return;
    return runControl(async () => {
      const reason = typeof globalThis.prompt === 'function' ? (globalThis.prompt('中止理由（可选）', '') ?? '') : '';
      const result = await request('/task-cancel', { rootId, taskId, expectedHash: preview.fingerprint, reason });
      setCancelPreview(null);
      setNotice(`任务已中止；${result?.inFlightCallIds?.length ?? 0} 个在途调用需要单独处理。`);
      await changed();
    });
  };
  const archive = () => runControl(async () => {
    if (typeof onArchive !== 'function') throw new Error('归档接口不可用');
    const result = await onArchive(taskId);
    setNotice(result === false ? '已取消归档。' : '任务已归档；已从活动任务中移除。');
  });
  return h('section', { className: 'sa-task-detail', 'aria-label': '任务详情' },
    h('header', { className: 'sa-detail-head' },
      h('div', { className: 'sa-detail-heading' },
        h('h2', { className: 'sa-detail-title' }, label),
        h('div', { className: 'sa-detail-meta' },
          StatusPill({ tone: meta.tone, label: meta.label }),
          archived ? h('span', { className: 'sa-conv-tag' }, '只读') : task.memory === 'cold' ? h('span', { className: 'sa-conv-tag' }, '休眠') : null,
          task.pinned ? h('span', { className: 'sa-conv-tag' }, '已固定') : null,
          h('span', null, `任务 ${shortId(task.id)}`),
          h('span', null, `创建 ${tdTime(task.createdAt)}`),
          task.provisional ? h('span', { className: 'sa-conv-tag' }, '待派发') : null,
          paused && task.pausedAt ? h('span', null, `暂停于 ${tdTime(task.pausedAt)}`) : null,
          cancelled && task.cancelledAt ? h('span', null, `中止于 ${tdTime(task.cancelledAt)}`) : null),
        h('div', { className: 'sa-detail-counts' },
          ...[['内部调用', stats.total], ['排队', stats.queued], ['进行中', stats.running], ['成功', stats.succeeded], ['待接受', stats.awaiting]]
            .map(([name, value]) => h('div', { className: 'sa-detail-count', key: name }, h('b', null, String(value)), h('span', null, name)))),
        !archived ? h('div', { className: 'sa-detail-note' },
          cancelled ? '任务已中止；在途调用需要单独处理，之后可归档。'
            : paused ? `已暂停：不再发起新调用/查询/实例；在途调用继续，未启动的排队调用已挂起${held ? `（${held} 个）` : ''}。`
              : phase === 'confirm' ? '手动确认会接受尚未验收的输出并归档此项工作。休眠不会自动验收。'
              : '暂停只阻止新派发；在途调用会继续，未启动的排队调用会挂起。') : null,
        controlError ? h('p', { className: 'sa-control-error', role: 'alert' }, controlError) : null,
        notice ? h('p', { className: 'sa-control-notice', role: 'status' }, notice) : null,
        topic ? h('div', { className: 'sa-muted' }, `话题：${topic.label}`) : null,
        !archived && !task.provisional && preference ? h('div', { className: 'sa-workbench-toolbar sa-section-gap' },
          tdButton(task.pinned ? '取消固定' : '固定', () => preference(taskId, { pinned: !task.pinned }), busy || preferenceBusy),
          topicId !== taskId || topic?.count > 1 ? tdButton('拆为独立话题', () => preference(taskId, { topicId: taskId }), busy || preferenceBusy) : null,
          destinations.length ? h('select', { 'aria-label': '选择要并入的话题', value: target?.id ?? '', disabled: busy || preferenceBusy,
            onChange: event => setMergeTarget(event.target.value) },
            h('option', { value: '' }, '选择要并入的话题…'),
            destinations.map(item => h('option', { key: item.id, value: item.id }, `${item.label.slice(0, 60)} · ${shortId(item.id)}`))) : null,
          destinations.length ? tdButton('并入话题', () => preference(taskId, { topicId: target.id }), busy || preferenceBusy || !target) : null) : null,
        !archived && cancelPreview ? h('section', { className: 'sa-control-preview', 'aria-label': '中止任务预览' },
          h('h4', null, '中止任务预览 · 人工确认'),
          h('p', null, `未启动排队调用：${cancelPreview.cancelable?.length ?? 0} 个；共享保留：${cancelPreview.shared?.length ?? 0} 个；在途调用（不会自动取消）：${cancelPreview.inFlight?.length ?? 0} 个。`),
          h('p', null, '中止只停止新派发并取消未启动的排队调用；不承诺回滚外部效果，在途调用需要单独处理。'),
          h('div', { className: 'sa-control-list' }, h('strong', null, '将取消'),
            ...(cancelPreview.cancelable ?? []).map(item => h('div', { key: item.id }, `${item.id} · ${saStatusLabel(item.status)}`))),
          h('div', { className: 'sa-control-list' }, h('strong', null, '共享保留'),
            ...(cancelPreview.shared ?? []).map(item => h('div', { key: item.id }, `${item.id} · 任务 ${item.owners?.join(', ') ?? '—'}`))),
          h('div', { className: 'sa-control-list' }, h('strong', null, '在途，需单独处理'),
            ...(cancelPreview.inFlight ?? []).map(item => h('div', { key: item.id }, `${item.id} · ${saStatusLabel(item.status)}`))),
          h('div', { className: 'sa-detail-actions' },
            tdButton('确认中止', confirmCancel, busy, 'sm warn'),
            tdButton('取消预览', () => { if (!busy) setCancelPreview(null); }, busy))) : null),
      h('div', { className: 'sa-detail-actions' },
        !archived && !cancelled ? tdButton(paused ? '恢复任务' : '暂停任务', paused ? resume : pause, busy || preferenceBusy, paused ? 'sm primary' : 'sm warn') : null,
        !archived && !cancelled ? tdButton('中止任务…', openCancel, busy || preferenceBusy, 'sm warn') : null,
        !archived && archiveFromDetail && typeof onArchive === 'function' ? tdButton(archiveLabel, archive, busy || preferenceBusy, 'sm') : null,
        onOpenSession ? tdButton('打开主会话', () => onOpenSession()) : null)),
    h(TaskConversation, { rootId, taskId: task.id, request, onError, onOpenSession }),
    h('section', { className: 'sa-raw-dossier', 'aria-label': '原始任务档案' },
      h('div', { className: 'sa-raw-card' },
        h('div', { className: 'sa-raw-head' },
          h('div', { className: 'sa-raw-heading' },
            h('h3', { className: 'sa-raw-title' }, '原始档案 · 调试用'),
            h('p', { className: 'sa-raw-sub' }, '默认折叠。包含业务记录、原始事件和导出入口；只读，不会发送给模型。')),
          tdButton(rawOpen ? '收起原始档案' : '展开原始档案', () => setRawOpen(value => !value), false, 'sm'))),
      rawOpen ? h('div', { style: { marginTop: '10px' } }, h(TaskDossier, { rootId, request, selector: { taskId: task.id }, onError })) : null));
}

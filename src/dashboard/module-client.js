import { h, useEffect, useState } from './react.js';
import { OrganizationTree, RequestInbox, HandoffSummary, WORKBENCH_STYLE, memberVisible } from './workbench.js';
import { owned, canRetry, filterCalls, createStateLoader, operationalSummary, instanceTone, taskPhase, taskHasAnomaly, taskConfirmable, taskPaused, taskCancelled, taskLabel } from './workbench-model.js';
import { Icon, StatusPill, Stat, CardHead, Empty, OVERVIEW_STYLE, shortId } from './overview.js';
import { AssetWorkspace } from './asset-workspace.js';
import { ToolManager } from './tool-manager.js';
import { TaskDossier } from './dossier.js';
import { TaskDetail, TASK_DETAIL_STYLE } from './task-detail.js';
import { saStatusLabel, saInstanceStatusLabel, saRoleLabel, saDeliveryPurposeLabel } from './zh-cn.js';
import { createRequest, createScopedRequest, isPresenceRetryable } from './request.js';
import { DASHBOARD_STYLE } from './styles.js';
import { RawDetail } from './raw-detail.js';
import { TaskBoard } from './task-board.js';
import { InstancePanel } from './instance-panel.js';
import { CallPanel } from './call-panel.js';
import { requestStorage, storageSize } from './storage-model.js';

export const inject = ['slots'];
let clientContext;

const request = createRequest(fetch);

// Never put a provider's account tuple or raw Host diagnostic in a UI message.
function workbenchMessage(message) {
  if (/pool .*exhausted|codex\/\[|codex API request failed|model request failed|user-[A-Za-z0-9]{12,}/i.test(message)) return '模型请求失败，请检查模型配置和服务可用性。';
  if (/Agent Host error:|authorization:\s*bearer|api[_-]?key\s*[:=]/i.test(message)) return '宿主请求失败，已隐藏连接信息。';
  return message;
}
function workbenchTitle(value) {
  const text = workbenchMessage(String(value ?? '')).replace(/\s+/g, ' ').trim();
  const first = text.split(/[。；;：:]/, 1)[0] || text;
  return first.length > 32 ? `${first.slice(0, 31)}…` : first;
}
function pendingResultCount(snapshot) {
  return (snapshot.deliveries ?? []).filter(d => ['sent', 'unconfirmed'].includes(d.state)).length;
}
function stepRetryBlocker(snapshot, issue, call, uncertainCount) {
  if (!snapshot.enabled || snapshot.userPaused) return '团队已禁用或手动暂停。';
  if (!call || !owned(call, snapshot.rootId) || !['paused', 'running'].includes(call.status)) return '原工作不属于当前团队或已不再活动。';
  if (uncertainCount !== 1 || !Array.isArray(issue.deliveryIds) || issue.deliveryIds.length !== 1) return '需要先核实记录，团队仅剩一项未确认执行时才可重试。';
  const d = snapshot.deliveries.find(item => item.id === issue.deliveryIds[0]);
  if (!d?.id || d.callId !== call.id) return '未确认的执行与当前工作不直接对应。';
  if (d.state !== 'unconfirmed') return '尚未确认原执行已停止。';
  if (d.purpose !== 'execute') return '只支持重试执行岗位的工作，不支持查询或审阅。';
  if (snapshot.deliveries.some(item => item.state === 'queued') || snapshot.requests?.some(r => r.status === 'open' && r.assignment?.callId === call.id)) return '还有待发送的分派或待答复的请求。';
  return '';
}

const button = (text, onClick, disabled = false, tone = '') => h('button', { type: 'button', className: ['sa-btn', ...tone.split(' ').filter(Boolean).map(name => `sa-btn-${name}`)].join(' '), onClick, disabled }, text);
const json = value => h('pre', { className: 'sa-code' }, JSON.stringify(value, null, 2));
const stat = (label, value, sub, tone) => Stat({ label, value, sub, tone });
const card = ({ title, sub, right, id, icon = 'doc', accent, children }) => h('article', { className: 'sa-card', ...(id ? { 'aria-label': id } : {}) },
  CardHead({ icon, title, sub, right, accent }),
  children);
const row = (title, meta, actions, key) => h('div', { className: 'sa-row', key },
  h('div', { className: 'sa-row-main' }, h('div', { className: 'sa-row-title' }, title), meta ? h('div', { className: 'sa-row-meta' }, meta) : null),
  actions);

export function ModuleView({ sessionId, session, ctx }) {
  const rootId = sessionId ?? session?.id;
  const [storedState, updateState] = useState(null), [storedError, updateError] = useState('');
  const [detail, updateDetail] = useState(null), [pageRequest, updatePageRequest] = useState(null), [busy, updateBusy] = useState(false);
  // A conversation slot may reuse this component across sessions. Both old
  // responses and retained click handlers must lose authority immediately.
  const [scope] = useState({ rootId, generation: 0, changed: false });
  const [showTaskHistory, updateShowTaskHistory] = useState(false), [notice, updateNotice] = useState('');
  if (scope.rootId !== rootId) { scope.loader?.cancel(); scope.loader = null; scope.disposed = false; scope.working = false; scope.pollError = ''; scope.rootId = rootId; scope.generation++; scope.changed = true; }
  const generation = scope.generation;
  // Append workbench hooks after legacy scope slots: VM tests and reused
  // conversation components retain their existing state slots.
  const [query, setQuery] = useState(''), [callStatus, setCallStatus] = useState('all'), [callMode, setCallMode] = useState('board');
  const [autoRefresh, setAutoRefresh] = useState(false);
  const [workspaceTab, setWorkspaceTab] = useState('runtime');
  const [dossierSelector, setDossierSelector] = useState(null);
  const [recoveryFacts, updateRecoveryFacts] = useState(null);
  const [storage, updateStorage] = useState(null), [storageJob, updateStorageJob] = useState('');
  const current = () => scope.rootId === rootId && scope.generation === generation && !scope.disposed;
  const guarded = setter => value => { if (current()) setter(value); };
  const setState = value => { if (current()) { scope.changed = false; updateState(value); } };
  const setError = message => guarded(updateError)(workbenchMessage(message)), setDetail = guarded(updateDetail), setPageRequest = guarded(updatePageRequest), setBusy = guarded(updateBusy);
  const setShowTaskHistory = guarded(updateShowTaskHistory), setNotice = guarded(updateNotice), setRecoveryFacts = guarded(updateRecoveryFacts);
  const state = scope.changed ? null : storedState, error = scope.changed ? '' : storedError;
  const scopedRequest = createScopedRequest(current, fetch);
  const getLoader = () => scope.loader ??= createStateLoader(signal => scopedRequest(`/state?rootId=${encodeURIComponent(rootId)}`, undefined, signal), setState);
  const refresh = async () => {
    await getLoader().load();
  };
  useEffect(() => {
    let active = true;
    scope.disposed = false;
    setQuery(''); setCallStatus('all'); setCallMode('list'); setWorkspaceTab('runtime'); setDossierSelector(null);
    setState(null); setError(''); setDetail(null); setPageRequest(null); setBusy(false);
    setShowTaskHistory(false); setNotice(''); setRecoveryFacts(null); updateStorage(null); updateStorageJob('');
    getLoader().load().catch(err => { if (active && err.name !== 'AbortError') setError(err.message); });
    const loader = getLoader();
    return () => { active = false; loader.cancel(); if (scope.loader === loader) { scope.loader = null; scope.disposed = true; } };
  }, [rootId]);
  useEffect(() => {
    if (!autoRefresh) return;
    let active = true, timer;
    const loader = getLoader();
    const tick = async () => {
      if (!active || !current()) return;
      try { if (!scope.working) await getLoader().load(); }
      catch (err) { if (active && current() && err.name !== 'AbortError' && scope.pollError !== err.message) { scope.pollError = err.message; setError(err.message); } }
      if (active && current()) timer = setTimeout(tick, 5000);
    };
    timer = setTimeout(tick, 5000);
    return () => { active = false; clearTimeout(timer); loader.invalidate(); };
  }, [rootId, autoRefresh]);
  const run = async fn => {
    if (!current() || scope.working) return undefined;
    scope.working = true; getLoader().invalidate(); setBusy(true); setError(''); setNotice('');
    try { return await fn(); }
    catch (err) { setError(err.message); return undefined; }
    finally { if (current()) scope.working = false; setBusy(false); }
  };
  const openDossier = selector => { if (current()) { setDossierSelector(selector); setWorkspaceTab('dossier'); } };
  const action = (name, args) => run(async () => { const result = await scopedRequest('/action', { rootId, name, args }); setDetail(result.result); setPageRequest(null); await refresh(); });
  const read = (operation, args, offset = 0) => run(async () => {
    const params = new URLSearchParams({ rootId, ...args, offset: String(offset), limit: '4000' });
    const result = await scopedRequest(`/${operation}?${params}`);
    setDetail(result); setPageRequest({ operation, args });
  });
  // Show the same output manifest the server will revalidate, never cached counts.
  const archiveTaskNow = async taskId => {
    const task = (state?.tasks ?? []).find(item => item.id === taskId);
    if (!task || task.state !== 'active') throw new Error('任务已归档或不存在');
    const label = taskLabel(task, state?.calls ?? []) || taskId;
    const confirm = globalThis.window?.confirm ?? globalThis.confirm;
    if (typeof confirm !== 'function') throw new Error('任务确认需要可用的人工确认对话框');
    const preview = await scopedRequest(`/task-preview?${new URLSearchParams({ rootId, taskId })}`);
    const pending = preview?.pendingOutputs;
    if (preview?.taskId !== taskId || !/^[a-f0-9]{64}$/.test(preview.fingerprint ?? '') || !Array.isArray(pending) ||
        pending.some(item => !item?.callId || !/^[a-f0-9]{64}$/.test(item.resultHash ?? ''))) throw new Error('任务当前不可归档；请刷新后重试');
    const manifest = pending.map(item => `${item.callId} · ${item.resultHash.slice(0, 12)}`).join('\n');
    const prompt = [`${preview.recovering ? '继续未完成的归档' : '确认完成并归档任务'}「${label}」吗？`,
      `将接受 ${pending.length} 份内部输出。`, manifest,
      '归档会从 Coordinator 上下文中移除此任务的全部内容，包括原始请求与结果。模型上下文中不保留摘要，审计记录仍可查看。'];
    if (!confirm.call(globalThis.window ?? globalThis, prompt.filter(Boolean).join('\n'))) return false;
    const result = await scopedRequest('/task-confirm', { rootId, taskId, expectedHash: preview.fingerprint });
    if (result?.result?.taskId !== taskId || result.result.archived !== true) throw new Error('归档结果未确认，请刷新后重试');
    const accepted = result?.result?.acceptedCallIds?.length ?? 0;
    setNotice(accepted ? `任务已归档，同时接受了 ${accepted} 份内部输出。` : '任务已归档。');
    await refresh();
    return true;
  };
  const archiveTask = taskId => run(() => archiveTaskNow(taskId));
  const inspectRecovery = () => run(async () => {
    const result = await scopedRequest('/action', { rootId, name: 'inspect_recovery', args: {} });
    const facts = result.result ?? { ok: true };
    setRecoveryFacts(JSON.parse(JSON.stringify(facts, (key, value) => typeof value === 'string' ? workbenchMessage(value) : value)));
  });
  const retryStep = deliveryId => run(async () => {
    const confirm = globalThis.window?.confirm ?? globalThis.confirm;
    if (typeof confirm !== 'function') throw new Error('无法打开确认对话框，未发起重试。');
    const args = { rootId, deliveryId };
    const preview = await scopedRequest('/retry-preview', args);
    if (!current()) return;
    if (typeof preview?.token !== 'string' || !preview.token.trim() || typeof preview.label !== 'string' || !preview.label.trim() ||
        !Number.isSafeInteger(preview.queuedCount) || preview.queuedCount < 0) throw new Error('重试预览信息不完整，请刷新后重新检查。');
    const question = [`重试本步骤「${workbenchMessage(preview.label).replace(/\s+/g, ' ').slice(0, 120)}」？`,
      '请先核实旧执行已结束、故障已排除，并检查已有文件和外部任务。',
      '原结果尚未确认，重试可能重复写入文件、提交外部任务或产生费用。不会回滚之前的操作。',
      `将优先重试当前步骤，后续排队工作不会抢先执行（当前排队 ${preview.queuedCount} 项）。`,
      '确认已核实并接受重复执行的风险？'].join('\n\n');
    if (confirm.call(globalThis.window ?? globalThis, question) !== true || !current()) return;
    setRecoveryFacts(null);
    let result;
    try { result = await scopedRequest('/retry-confirm', { ...args, token: preview.token }); }
    catch (err) {
      setError(`未确认重试结果：${workbenchMessage(err.message)}。请先刷新核对，不要重复提交。`);
      return;
    }
    setNotice(workbenchMessage(result?.summary || '已提交重试请求，请查看工作进度。'));
    await refresh();
  });
  const recover = (decision, targetId) => {
    const reason = globalThis.prompt?.('请输入恢复决定的理由（将写入记录）');
    if (!reason) return;
    const confirm = globalThis.window?.confirm ?? globalThis.confirm;
    const text = decision === 'resume-queued'
      ? '只恢复从未发送的工作吗？已发送或未确认的工作不会重放。'
      : decision === 'abandon-delivery'
        ? '将此待处理投递标为结果未知并放弃吗？系统不会重放，也不会回滚外部影响。'
        : '将此调用及其仍在活动的后代调用标为结果不确定并放弃吗？系统不会回滚外部影响。';
    if (typeof confirm !== 'function') return run(async () => { throw new Error('恢复操作需要可用的人工确认对话框'); });
    if (decision === 'resume-queued') {
      if (confirm.call(globalThis.window ?? globalThis, text)) return run(async () => {
        const { result } = await scopedRequest('/action', { rootId, name: 'recover_root', args: { decision, reason } });
        setRecoveryFacts(null);
        await refresh();
        setNotice(result?.verification?.summary ?? '已请求恢复，请核对最新工作状态。');
      });
      return;
    }
    return run(async () => {
      const args = { rootId, decision, reason, ...(decision === 'abandon-delivery' ? { deliveryId: targetId } : { callId: targetId }) };
      const preview = await scopedRequest('/recovery-preview', args);
      const impact = [text, `目标：${preview.label}（${targetId}）`,
        `影响范围：${preview.callIds.length} 个调用、${preview.deliveryIds.length} 条投递、${preview.taskIds.length} 个关联任务。`,
        `调用：${preview.callIds.join('、') || '无'}`,
        `投递：${preview.deliveryIds.join('、') || '无'}`, `关联任务：${preview.taskIds.join('、') || '无'}`,
        '其余安全排队工作可能恢复。确认仅在当前状态下有效（两分钟）。'];
      if (!current() || !confirm.call(globalThis.window ?? globalThis, impact.join('\n'))) return;
      const result = await scopedRequest('/recovery-confirm', { ...args, token: preview.token });
      setRecoveryFacts(null); setDetail(result); setPageRequest(null); await refresh();
      setNotice(result.verification?.summary ?? '处置已提交，请核对最新工作状态。');
    });
  };
  const inspectAndContinue = item => {
    const candidates = (state?.instances ?? []).filter(instance => owned(instance, rootId) && instance.status === 'idle');
    if (!candidates.length) return run(async () => { throw new Error('先创建或等待一个空闲的自有模块实例，用于检查与修复。'); });
    const targetInstanceId = globalThis.prompt?.(`选择检查/修复团队的实例 ID：\n${candidates.map(instance => `${instance.id} · ${instance.alias}`).join('\n')}`, candidates.find(instance => instance.id === item.instanceId)?.id ?? candidates[0].id);
    if (!targetInstanceId) return;
    if (!candidates.some(instance => instance.id === targetInstanceId)) return run(async () => { throw new Error('请选择列表中的空闲自有实例。'); });
    const raw = globalThis.prompt?.('目标模块需要的调用输入（JSON；按原生端口校验，不自动复制旧输入）', '{}');
    if (raw === null || raw === undefined) return;
    return run(async () => {
      let inputs;
      try { inputs = JSON.parse(raw); } catch { throw new Error('调用输入的 JSON 格式无效'); }
      const result = await scopedRequest('/recovery-call', { rootId, sourceCallId: item.id, targetInstanceId, inputs });
      setDetail(result.result); setPageRequest(null); await refresh();
    });
  };
  const cancelForReview = item => {
    const reason = globalThis.prompt?.('请输入取消此调用的理由');
    if (!reason) return;
    return action('cancel_call', { callId: item.id, reason });
  };

  const instances = state?.instances ?? [], calls = state?.calls ?? [], paused = Boolean(state?.paused);
  // Retired groups stay in the tree for audit/recall, but they are not live team
  // capacity: collapse them and keep them out of the team-instance counters.
  const activeInstances = instances.filter(instance => instance.status !== 'retired');
  const userPaused = Boolean(state?.userPaused);
  const tasks = state?.tasks ?? [], activeTasks = tasks.filter(task => task.state === 'active'), historicalTasks = tasks.filter(task => task.state !== 'active');
  const confirmableTasks = activeTasks.filter(task => taskConfirmable(task, state));
  const anomalousTasks = activeTasks.filter(task => taskHasAnomaly(task, calls));
  const workDisabled = paused || state?.enabled !== true;
  const newWorkDisabled = workDisabled || userPaused;
  const toggleUserPause = () => run(async () => {
    await scopedRequest(userPaused ? '/continue' : '/pause', { rootId });
    await refresh();
  });
  const stalled = (state?.supervision ?? []).some(item => item.stall);
  const visibleSessions = (state?.sessions ?? []).filter(memberVisible);
  const instanceMembers = id => {
    if (instances.find(instance => instance.id === id)?.status === 'retired') return [];
    return visibleSessions.filter(member => member.instanceId === id);
  };
  const renderInstance = instance => {
    const members = instanceMembers(instance.id);
    const busyMembers = members.filter(member => member.sessionState === 'working' || member.sessionState === 'draining').length;
    const retiredGroup = instance.ownerGroupId && instance.ownerGroupId !== rootId && !instances.some(value => value.id === instance.ownerGroupId);
    const queuedIds = instance.queuedCallIds ?? [];
    const queuedCalls = queuedIds.map(id => calls.find(call => call.id === id)).filter(Boolean);
    const instanceCallIds = new Set(calls.filter(call => call.instanceId === instance.id).map(call => call.id));
    const instanceTasks = tasks.filter(task => (task.instanceIds ?? []).includes(instance.id)
      || (task.callIds ?? []).some(id => instanceCallIds.has(id)));
    const activeInstanceTasks = instanceTasks.filter(task => task.state === 'active');
    const archivedInstanceTasks = instanceTasks.filter(task => task.state !== 'active');
    const orderedInstanceTasks = [...activeInstanceTasks, ...archivedInstanceTasks];
    const taskLabels = orderedInstanceTasks.map(task => `${task.state === 'archived' ? '已归档 · ' : taskCancelled(task) ? '已中止 · ' : taskPaused(task) ? '已暂停 · ' : ''}${taskLabel(task, calls) || shortId(task.id)}`);
    const taskText = taskLabels.length ? `${taskLabels.slice(0, 2).join('、')}${taskLabels.length > 2 ? ` 等 ${taskLabels.length} 个` : ''}` : '尚未关联任务';
    const group = instance.ownerGroupId && instance.ownerGroupId !== rootId ? instances.find(value => value.id === instance.ownerGroupId) : null;
    const groupText = !instance.ownerGroupId || instance.ownerGroupId === rootId ? '根项目组' : `项目组：${group?.alias ?? shortId(instance.ownerGroupId)}`;
    const canPromote = queuedCalls.length > 0 && owned(instance, rootId) && !newWorkDisabled;
    return h('div', { key: instance.id, className: 'sa-instance', 'data-tone': instanceTone(instance.status) },
      h('div', { className: 'sa-instance-head' },
        h('span', { className: 'sa-instance-name', title: instance.alias || instance.id }, instance.alias || instance.id),
        StatusPill({ tone: instanceTone(instance.status), label: saInstanceStatusLabel(instance.status) }),
        queuedIds.length ? StatusPill({ tone: 'violet', label: `排队 ${queuedIds.length}` }) : null,
        instance.contextPressure?.over ? StatusPill({ tone: 'amber', label: ['事件量提醒', ...new Set((instance.contextPressure.sessions ?? []).map(s => s.role).filter(Boolean))].join(' · ') }) : null,
        h('span', { className: 'sa-instance-id sa-mono', title: instance.id }, shortId(instance.id))),
      h('div', { className: 'sa-instance-meta' },
        h('span', null, `${(instance.activeCallIds ?? []).length} 个活动调用${queuedIds.length ? ` · ${queuedIds.length} 个排队` : ''}`),
        h('span', null, '单 Supervisor · 串行'),
        h('span', null, `${members.length} 名成员${busyMembers ? ` · ${busyMembers} 执行中` : ''}`),
        retiredGroup ? h('span', null, '所属组已退役') : null,
        owned(instance, rootId) ? null : h('span', null, '只读：归其他会话管理'),
        instance.contextPressure?.over ? h('span', null, `事件数 ${instance.contextPressure.events}/${instance.contextPressure.limit}（非 Token 上限）`) : null),
      members.length ? h('div', { className: 'sa-instance-meta' },
        h('span', null, '角色上下文'), ...members.map(member => {
          const usage = member.contextUsage;
          const label = member.displayName || member.position || member.role;
          return h('span', { key: member.id, title: usage ? `${usage.usedTokens} / ${usage.contextWindow} Tokens` : 'Host 未提供有效的上下文窗口数据' },
            `${label} ${usage ? `${usage.percent}%` : '未知'}`);
        })) : null,
      h('div', { className: 'sa-instance-meta sa-instance-taskmap' },
        h('span', { className: 'sa-instance-group' }, groupText),
        h('span', { className: 'sa-instance-tasks', title: orderedInstanceTasks.map((task, index) => `${taskLabels[index]} · ${task.id}`).join('\n') }, `任务：${taskText}`),
        queuedCalls.length ? h('span', { className: 'sa-instance-queue', title: queuedCalls.map(call => call.id).join(' · ') },
          `排队中：第 1 位 ${shortId(queuedCalls[0].id)}${queuedCalls.length > 1 ? `，共 ${queuedCalls.length} 个` : ''}`) : null),
      h('div', { className: 'sa-instance-actions' },
        queuedCalls.length ? button('新建项目组并行', () => action('promote_queued_call', { callId: queuedCalls[0].id, reason: '从实例分组新建项目组并行' }), busy || !canPromote, 'sm primary') : null,
        h('details', { className: 'sa-instance-advanced' },
          h('summary', null, '高级操作'),
          h('p', { className: 'sa-instance-note' }, '实例由 Coordinator 创建和调度；这里只保留故障处置。'),
          h('div', { className: 'sa-instance-actions' },
            instance.status === 'creating' ? button('重试编制', () => action('retry_instantiation', { instanceId: instance.id }), busy || newWorkDisabled || !canRetry(instance, rootId), 'sm') : null,
            button('退役', () => action('dispose_instance', { instanceId: instance.id }), busy || workDisabled || !owned(instance, rootId) || instance.status !== 'idle', 'sm')))));
  };
  const taskBoard = TaskBoard({ activeTasks, calls, instances, state, busy, archiveTask, openDossier, button });
  // Resolve the host navigation service at click time through Cordis' safe
  // accessor: the plugin only declares `slots`, so `ctx.uiWorkspace` is not a
  // guaranteed property (and the conversation slot does not pass `ctx` at all).
  // The old attribute lookup therefore produced undefined and the button did
  // nothing. `ctx.get` also tolerates the service loading after apply().
  const workspaceOf = scope => {
    if (!scope) return null;
    try {
      const value = typeof scope.get === 'function' ? scope.get('uiWorkspace') : null;
      if (typeof value?.openSession === 'function') return value;
    } catch {}
    try {
      const value = scope.uiWorkspace;
      if (typeof value?.openSession === 'function') return value;
    } catch {}
    return null;
  };
  const openSession = id => run(async () => {
    if (!id) throw new Error('缺少要打开的会话 ID');
    const workspace = workspaceOf(ctx) ?? workspaceOf(clientContext);
    if (!workspace) throw new Error('无法打开会话：uiWorkspace 服务尚未就绪');
    await workspace.openSession(id);
  });
  const renameMember = member => {
    const next = globalThis.prompt?.('成员显示名（留空清除自定义名称）', member.displayName ?? '');
    if (next === null || next === undefined) return;
    return run(async () => {
      await scopedRequest('/member-name', { rootId, memberId: member.id, displayName: next });
      await refresh();
    });
  };
  const resolve = item => {
    const decision = globalThis.prompt?.('请输入对该请求的决定（若规定了可选值，请使用原值）');
    if (!decision?.trim()) return;
    const note = globalThis.prompt?.('回复备注（可选）', '');
    if (note === null) return;
    return action('resolve_request', { requestId: item.id, decision: decision.trim(), note: note ?? '' });
  };

  if (state?.recovery) {
    const snapshot = state.recovery;
    const role = snapshot.sessions.find(s => s.id === snapshot.sessionId)?.displayName || (snapshot.role === 'Supervisor' ? '主管（Supervisor）' : snapshot.role);
    return h('section', { className: 'slot-module-dashboard' },
      h('style', null, DASHBOARD_STYLE + WORKBENCH_STYLE + OVERVIEW_STYLE),
      h('div', { className: 'sa-shell', style: { overflowWrap: 'anywhere' } },
        h('header', { className: 'sa-top' }, h('strong', null, 'Slot Agents · 只读记录'),
          button(busy ? '正在恢复…' : '重试恢复', () => run(async () => {
            const next = await getLoader().load();
            if (!next) return;
            const result = next.recovery ? next.recovery.sessionId === snapshot.sessionId ? '同一岗位仍被占用，未能恢复。' : '当前阻塞岗位已变化，请核对下方提示。' : '已进入工作台，请检查待处理事项。';
            setNotice(`${new Date().toLocaleTimeString()} · ${result}`);
          }), busy, 'primary')),
        notice ? h('p', { role: 'status' }, notice) : null,
        h('div', { className: 'sa-alert sa-alert-error', role: 'alert' },
          `${role} 会话已被占用：${snapshot.sessionId}。团队尚未恢复。请等待该会话释放，或退出 DSH 后先打开根会话，再重试。`, error && ` ${error}`),
        h('p', { className: 'sa-muted' }, '以下为上次保存的记录，不代表实时状态。', snapshot.updatedAt ? new Date(snapshot.updatedAt).toLocaleString() : ''),
        snapshot.pending != null ? h('p', null, `该岗位有 ${snapshot.pending} 项待处理投递。团队共 ${snapshot.uncertain} 项已发送但未确认、${snapshot.queued} 项排队。重试不会强制释放会话。`) : null,
        card({ icon: 'network', title: `任务（${snapshot.tasks.length}）`, children: h('ul', null, snapshot.tasks.map(t => h('li', { key: t.id }, `${t.id} · ${t.state}`))) }),
        card({ icon: 'network', title: `角色（${snapshot.sessions.length}）`, children: h('ul', null, snapshot.sessions.map(s => h('li', { key: s.id }, `${s.displayName || s.role} · ${s.id}${s.id === snapshot.sessionId ? '（占用）' : ''}`))) })));
  }
  if (!state) return h('section', { className: 'slot-module-dashboard' },
    h('style', null, DASHBOARD_STYLE + WORKBENCH_STYLE + OVERVIEW_STYLE + TASK_DETAIL_STYLE),
    h('div', { className: 'sa-shell' },
      h('header', { className: 'sa-top' },
        h('div', { className: 'sa-brand' }, h('span', { className: 'sa-logo' }, '◈'),
          h('div', null, h('div', { className: 'sa-brand-title' }, 'Slot Agents · 模块团队'),
            h('div', { className: 'sa-brand-sub' }, '原生模块团队 · 实例隔离 · 独立审阅'))),
        h('div', { className: 'sa-top-actions' }, button('刷新', () => run(refresh), busy, 'primary'))),
      error ? h('div', { className: 'sa-alert sa-alert-error', role: 'alert' }, error) : null,
      card({ icon: 'network', title: '初始化 Slot Agents', sub: '需要一个尚未聊天的新会话', children: h('div', null,
        h('p', { className: 'sa-muted' }, '请在尚未聊天的新会话中选择 Slot Agents。旧版运行记录需要显式迁移，或改用新会话。'),
        button('初始化原生根会话', () => run(async () => { await scopedRequest('/load', { rootId }); await refresh(); }), busy, 'primary')) })));

  const summary = operationalSummary(state);
  const openRequests = summary.requests;
  const succeededCount = calls.filter(item => item.status === 'succeeded').length;
  const acceptedCount = calls.filter(item => item.acceptance === 'accepted').length;
  const idleInstances = activeInstances.filter(item => item.status === 'idle').length;
  const busyInstances = activeInstances.filter(item => item.status === 'busy').length;
  const filteredCalls = filterCalls(calls, query, callStatus);
  const issues = state.issues ?? [];
  const uncertainCount = pendingResultCount(state);
  const queuedCount = calls.filter(c => c.status === 'queued').length;
  const resource = issues.find(issue => issue.kind === 'resource');
  const workItems = issues.filter(issue => issue !== resource);
  const heroTitle = !state.enabled ? '模块团队已禁用'
    : paused ? '团队已暂停'
      : userPaused ? '你已暂停团队'
        : confirmableTasks.length ? `有 ${confirmableTasks.length} 个任务等待你确认`
        : openRequests.length ? `有 ${openRequests.length} 个请求等待你决定`
          : anomalousTasks.length ? '有任务内部异常，建议查看档案'
            : '团队处理中，暂无需操作';
  const statusLine = !state.enabled ? '当前根会话已禁用，不再接收新的派发；已有记录仍可只读查看。'
    : paused ? `请查看下方待处理事项。${queuedCount} 项工作排队，恢复前不会继续派发。`
      : userPaused ? '你已暂停团队。暂停期间不派发新用户任务、新调用或新查询；在途调用会自然结束。'
        : `运行中 · ${activeTasks.length} 个活动任务 · ${confirmableTasks.length} 个待确认 · ${activeInstances.length} 个活动实例${openRequests.length ? ` · ${openRequests.length} 个请求待处理` : ''}`;
  const globalPill = StatusPill({
    tone: !state.enabled ? 'gray' : paused || userPaused ? 'amber' : 'green',
    label: !state.enabled ? '已禁用' : paused ? '已暂停' : userPaused ? '已暂停（你）' : '就绪',
  });

  const hero = h('section', { className: `sa-hero${paused ? ' is-paused' : ''}` },
    h('div', { className: 'sa-hero-main' },
      h('div', { className: 'sa-eyebrow' }, h('i'), 'SLOT AGENTS · 模块团队状态'),
      h('h1', { className: 'sa-hero-title' }, heroTitle),
      h('p', { className: 'sa-hero-sub' }, statusLine),
      h('div', { className: 'sa-hero-meta' },
        globalPill,
        h('span', { className: 'sa-meta-chip sa-mono', title: rootId }, h(Icon, { name: 'link', size: 11 }), `根 ${shortId(rootId)}`),
        h('span', { className: 'sa-meta-chip' }, `v${state.version ?? '—'}`),
        h('span', { className: 'sa-meta-chip' }, paused ? '人工决定后才能继续' : autoRefresh ? '自动刷新：开' : '自动刷新：关'))),
    paused ? h('div', { className: 'sa-hero-actions' },
      button('查看恢复依据', inspectRecovery, busy),
      button('重新检查工作状态', () => run(async () => {
        setRecoveryFacts(null);
        const latest = await getLoader().load();
        if (!latest || !current()) return;
        const result = latest.recovery ? '团队尚未恢复，无法核实当前执行数量。' : `${latest.paused ? '团队仍暂停' : '故障暂停已解除'}，仍有 ${pendingResultCount(latest)} 项执行待核实。`;
        setNotice(`${new Date().toLocaleTimeString()} · 已检查工作记录。${result}本次检查不测试模型服务。`);
      }), busy))
      : userPaused && state.enabled ? h('div', { className: 'sa-hero-actions' },
        button('恢复团队', toggleUserPause, busy, 'primary'))
        : state.enabled ? h('div', { className: 'sa-hero-actions' },
          button('暂停', toggleUserPause, busy, 'warn')) : null,
    h('div', { className: 'sa-hero-stats' },
      stat('活动任务', activeTasks.length, `${Math.max(0, activeTasks.length - confirmableTasks.length)} ${paused ? '待处理' : '处理中'} · ${confirmableTasks.length} 待确认`, activeTasks.length ? 'blue' : undefined),
      stat('待你确认', confirmableTasks.length, confirmableTasks.length ? '含输出接受与归档' : '无', confirmableTasks.length ? 'amber' : undefined),
      stat('团队实例', activeInstances.length, `${idleInstances} 空闲 · ${busyInstances} 占用中`, 'violet'),
      stat('待处理请求', openRequests.length, openRequests.length ? '需要你决定' : '无', openRequests.length ? 'violet' : undefined),
      paused ? stat('执行待核实', uncertainCount, `${anomalousTasks.length} 项任务失败或被拒绝`, 'amber')
        : stat('任务异常', anomalousTasks.length, anomalousTasks.length ? '内部调用失败 / 拒绝' : '无', anomalousTasks.length ? 'red' : undefined)));

  const issuePanel = issues.length || paused ? card({ title: '待处理事项', icon: 'inbox',
    sub: resource ? '模型请求失败。请先检查模型配置和服务可用性，再核对原执行结果。' : paused ? '请核对已有成果。刷新仅检查工作记录，不会重试模型请求。' : '按责任方查看下一步；刷新可重新检查工作状态。',
    children: workItems.map(issue => {
      const call = calls.find(c => c.id === issue.callId);
      const group = call && instances.find(i => i.id === call.instanceId);
      const affected = state.deliveries?.filter(d => issue.deliveryIds?.includes(d.id) || d.id === issue.deliveryId) ?? [];
      const roles = [...new Set(affected.map(d => {
        const seat = state.sessions?.find(s => s.id === d.sessionId);
        return seat?.displayName || (seat?.position === 'technical_artist' ? '技术美术师' : seat?.role ? saRoleLabel(seat.role) : seat?.position);
      }).filter(Boolean))];
      const title = [issue.owner, issue.title, ...roles, workbenchTitle(call?.objective || group?.alias)].filter(Boolean).join(' · ');
      const candidate = paused && issue.decision === 'abandon-call';
      const blocker = candidate ? stepRetryBlocker(state, issue, call, uncertainCount) : '';
      const retry = candidate && !blocker && issue.deliveryIds[0];
      const next = retry ? '先查看工作记录，确认旧执行已结束。重试会保留当前步骤；结束则放弃该工作及未完成的子工作，队列可能继续。'
        : blocker ? `暂不能重试：${blocker}${issue.next ?? ''}` : issue.next;
      return row(title, next, h('div', { className: 'sa-card-right', style: { flexWrap: 'wrap', maxWidth: '100%' } },
        retry ? button('检查并重试本步骤', () => retryStep(retry), busy, 'sm primary') : null,
        call ? button('查看工作记录', () => openDossier({ callId: call.id }), busy, 'sm') : null,
        issue.kind === 'paused' && call?.status === 'paused' && owned(call, rootId) ? button('继续这项工作', () => action('resume_call', { callId: call.id }), busy || newWorkDisabled, 'sm') : null,
        issue.kind === 'request' ? button('查看请求', () => setWorkspaceTab('runtime'), busy, 'sm') : null,
        paused && issue.decision === 'resume-queued' ? button('仅恢复从未发送的工作', () => recover('resume-queued'), busy, 'primary') : null,
        paused && issue.decision === 'abandon-call' && call && owned(call, rootId) ? button('预览并结束这项工作', () => recover('abandon-call', call.id), busy, 'sm warn') : null,
        paused && issue.decision === 'abandon-delivery' && issue.deliveryId ? button('预览并结束追踪', () => recover('abandon-delivery', issue.deliveryId), busy, 'sm warn') : null),
        `${issue.kind}:${issue.callId ?? issue.deliveryId ?? 'team'}`);
    }) }) : null;
  const pausedBlock = paused ? h('div', { className: 'sa-muted' },
    h('div', null,
      recoveryFacts ? h('div', { className: 'sa-section-gap', 'aria-label': '恢复依据' },
        h('div', { className: 'sa-card-sub' }, '恢复依据 · 只读事实，不代表已恢复'),
        json(recoveryFacts)) : null,
      (state.deliveries ?? []).length ? h('details', { className: 'sa-section-gap' },
        h('summary', null, '技术详情'),
        h('div', { className: 'sa-card-sub' }, `在途角色 ${visibleSessions.filter(member => member.busy === true).length} 个 · 活动调用 ${summary.active.length} 个 · 待处理投递`),
        ...(state.deliveries ?? []).map(delivery => row(`${saDeliveryPurposeLabel(delivery.purpose)} · ${saStatusLabel(delivery.state)}`,
          `${delivery.id}${delivery.queryId ? ` · 查询 ${delivery.queryId}` : ''}${delivery.callId ? ` · 调用 ${delivery.callId}` : ''}`,
          null))) : null)) : null;

  const stalledBlock = stalled ? h('div', { className: 'sa-alert sa-alert-error', role: 'alert' }, '部分调用已有一段时间未观察到宿主活动。此警告仅供参考，不会取消工作。') : null;

  const storageLabels = { stats: '刷新统计与清理预览', verify: '深度校验', migrate: '迁移历史快照', clean: '清理无引用内容' };
  const maintain = action => run(async () => {
    updateStorageJob(storageLabels[action]);
    try {
      const result = await requestStorage(scopedRequest, rootId, action, storage);
      if (!result) return;
      guarded(updateStorage)(result);
      setNotice(action === 'verify' ? '深度校验通过。' : `${storageLabels[action]}完成。`);
    } catch (err) {
      guarded(updateStorage)(null);
      throw err;
    } finally { guarded(updateStorageJob)(''); }
  });
  const storagePanel = workspaceTab === 'runtime' ? h('details', { key: rootId, className: 'sa-card' },
    h('summary', { style: { cursor: 'pointer', padding: '12px 16px', fontWeight: 600 } }, '存储管理',
      h('span', { className: 'sa-muted' }, ` · ${storageJob || '统计、校验与清理'}`)),
    h('div', { 'aria-busy': Boolean(storageJob), style: { padding: '0 16px 12px' } },
      h('p', { className: 'sa-muted' }, `仅本根会话 · ${rootId}`),
      h('div', { className: 'sa-workbench-toolbar' },
        button(storageLabels.stats, () => maintain('stats'), busy, 'primary'),
        button(storageLabels.verify, () => maintain('verify'), busy)),
      storageJob ? h('p', { role: 'status', className: 'sa-muted' }, `正在${storageJob}，请稍候…`) : null,
      storage ? h('div', { className: 'sa-hero-stats' },
        stat('总占用', storageSize(storage.bytes), `${storage.files} 个文件`),
        stat('快照版本', storage.revisions, `提交代数 ${storage.generation}`),
        stat('内容占用', storageSize(storage.contentBytes), '独立存储的内容'),
        stat('预计可清理', storageSize(storage.unusedBytes), `${storage.unusedFiles} 个无引用文件`))
        : h('p', { className: 'sa-muted' }, '请先刷新统计与清理预览。深度校验会读取历史内容，可能需要较长时间。'),
      row('迁移历史快照', '保留历史版本并更新存储格式。请先备份，旧版插件可能无法读取迁移后的数据。',
        button(storageLabels.migrate, () => maintain('migrate'), busy || !storage?.revisions, 'sm')),
      row('清理预览', storage && !storage.unusedFiles ? '没有可清理的内容。' : '仅永久删除无引用内容，不删除历史快照。执行前将再次确认。',
        button(storageLabels.clean, () => maintain('clean'), busy || !storage?.unusedFiles, 'sm warn')),
      h('p', { className: 'sa-muted' }, '请在协调员空闲时迁移或清理。存储统计不随工作台自动刷新。'))) : null;
  const tabs = h('nav', { className: 'sa-tabs', 'aria-label': '工作台视图' },
    ...[
      ['runtime', '运行工作台'],
      ['assets', '资产工作区'],
      ['tools', '工具管理'],
      ['dossier', '任务详情'],
    ].map(([id, label]) => button(label, () => {
      if (!current()) return;
      setWorkspaceTab(id);
      if (id === 'dossier' && !dossierSelector && activeTasks[0]) setDossierSelector({ taskId: activeTasks[0].id });
    }, false, workspaceTab === id ? 'primary' : '')));

  const assetsPanel = h('div', { style: workspaceTab === 'assets' ? undefined : { display: 'none' } },
    h(AssetWorkspace, { key: rootId, rootId, request: scopedRequest, onError: message => setError(String(message)) }));
  const dossierPanel = workspaceTab === 'dossier' ? (() => {
    const selectedTask = dossierSelector?.taskId ? tasks.find(item => item.id === dossierSelector.taskId) ?? null : null;
    const selectedCall = dossierSelector?.callId ? calls.find(item => item.id === dossierSelector.callId) ?? null : null;
    const callTask = selectedCall ? tasks.find(item => (item.callIds ?? []).includes(selectedCall.id)) ?? null : null;
    const pickerText = task => taskLabel(task, calls) || shortId(task.id);
    return h('div', null,
      h('div', { className: 'sa-task-picker' },
        h('div', { className: 'sa-picker-group' },
          h('span', { className: 'sa-picker-label' }, '活动任务'),
          ...activeTasks.map(task => button(pickerText(task), () => openDossier({ taskId: task.id }), false,
            `sm${dossierSelector?.taskId === task.id ? ' primary' : ''}`)),
          activeTasks.length ? null : h('span', { className: 'sa-muted' }, '暂无活动任务')),
        historicalTasks.length ? h('div', { className: 'sa-picker-group' },
          h('span', { className: 'sa-picker-label' }, '历史任务'),
          ...historicalTasks.slice(0, 20).map(task => button(pickerText(task), () => openDossier({ taskId: task.id }), false,
            `sm${dossierSelector?.taskId === task.id ? ' primary' : ''}`)),
          historicalTasks.length > 20 ? h('span', { className: 'sa-muted' }, `另有 ${historicalTasks.length - 20} 个历史任务未列出`) : null) : null,
        calls.length ? h('details', { className: 'sa-picker-calls' },
          h('summary', null, `调用档案（${calls.length}）`),
          h('div', { className: 'sa-picker-group', style: { marginTop: '6px' } },
            ...calls.map(item => button(item.objective || shortId(item.id), () => openDossier({ callId: item.id }), false,
              `sm${dossierSelector?.callId === item.id ? ' primary' : ''}`)))) : null),
      selectedTask ? h(TaskDetail, { key: selectedTask.id, rootId, task: selectedTask, calls, deliveries: state.deliveries ?? [], requests: state.requests ?? [], request: scopedRequest,
        onOpenSession: () => openSession(rootId), onError: err => setError(err?.message ?? String(err)),
        onChanged: () => refresh(), onArchive: archiveTaskNow })
        : selectedCall ? h('div', null,
          h('p', { className: 'sa-muted' }, '调用档案是只读原始记录；任务对话请在活动任务中选择所属任务。'),
          callTask ? h('div', { className: 'sa-top-actions', style: { marginBottom: '8px' } },
            button(`查看所属任务：${pickerText(callTask)}`, () => openDossier({ taskId: callTask.id }), false, 'sm primary')) : null,
          h(TaskDossier, { rootId, request: scopedRequest, selector: { callId: selectedCall.id }, onError: err => setError(err?.message ?? String(err)) }))
          : h('p', { className: 'sa-muted' }, '选择用户任务查看只读回合对话，或从调用明细打开原始档案。'));
  })() : null;
  const taskBoardCard = card({ icon: 'check', title: '活动用户任务',
    sub: '人类只确认任务；call 是 slot-agents 的内部拆解，模型完成任务不等于归档。',
    right: h('span', { className: 'sa-muted' }, `${activeTasks.length} 个活动任务 · ${confirmableTasks.length} 个待确认`),
    children: h('div', null,
      activeTasks.length ? taskBoard : h('div', { className: 'sa-empty' }, '暂无活动用户任务。'),
      h('p', { className: 'sa-muted' }, '“确认完成”会接受该任务中仍在等待验收的内部输出，并从 Coordinator 上下文中移除此任务的全部内容，包括原始请求与结果。模型上下文中不保留摘要，但审计记录会保留；归档前服务端仍会校验任务状态。'),
      historicalTasks.length ? h('div', { className: 'sa-section-gap' },
        button(showTaskHistory ? '隐藏任务历史' : '显示任务历史', () => setShowTaskHistory(!showTaskHistory), busy, 'sm'),
        showTaskHistory ? h('div', null, ...historicalTasks.map(task => row(taskLabel(task, calls) || task.id, `${saStatusLabel(task.state)} · ${task.id}`,
          h('div', { className: 'sa-card-right' }, button('任务详情', () => openDossier({ taskId: task.id }), busy, 'sm'))))) : null) : null) });

  const organizationCard = InstancePanel({ card, activeInstances, visibleSessions, instances, renderInstance, openSession, onRenameMember: renameMember });

  const callsCard = CallPanel({ card, calls, filteredCalls, instances, rootId, busy, workDisabled, newWorkDisabled, paused,
    query, callStatus, callMode,
    setQuery: value => { if (current()) setQuery(value); },
    setCallStatus: value => { if (current()) setCallStatus(value); },
    setCallMode: value => { if (current()) setCallMode(value); },
    action, read, openDossier, recover, inspectAndContinue, cancelForReview, button, succeededCount, acceptedCount });
  const internalFold = h('details', { className: 'sa-fold' },
    h('summary', null, h(Icon, { name: 'board', size: 14 }), '内部执行明细', h('span', { className: 'sa-muted' }, `${calls.length} 次 call · 供排查`)),
    h('div', { className: 'sa-fold-body' },
      h('p', { className: 'sa-muted' }, 'call 是 slot-agents 的内部拆解；正常流程由 Coordinator 与模块团队处理，通常无需操作。这里保留只读证据、任务档案与故障处置入口。'),
      callsCard,
      card({ icon: 'handoff', title: '交接 · 异常 · 运行监督', sub: '排队/在途投递、失败调用与停滞观察',
        children: HandoffSummary({ state }) })));

  const runtimeGrid = h('div', { className: 'sa-grid', style: workspaceTab !== 'runtime' ? { display: 'none' } : undefined },
    h('div', { className: 'sa-col' }, taskBoardCard, organizationCard, internalFold),
    h('aside', { className: 'sa-col' },
      card({ icon: 'inbox', title: '请求 · 待处理决定', sub: '下属向你提出的问题；答复不会授予新权限',
        children: RequestInbox({ state, rootId, busy, disabled: workDisabled, resolve }) })));

  const rawDetail = RawDetail({ detail, pageRequest, read, busy, button, json, card });

  return h('section', { className: 'slot-module-dashboard' },
    h('style', null, DASHBOARD_STYLE + WORKBENCH_STYLE + OVERVIEW_STYLE + TASK_DETAIL_STYLE),
    h('div', { className: 'sa-shell' },
      h('header', { className: 'sa-top' },
        h('div', { className: 'sa-brand' }, h('span', { className: 'sa-logo' }, '◈'),
          h('div', null, h('div', { className: 'sa-brand-title' }, 'Slot Agents · 模块团队'),
            h('div', { className: 'sa-brand-sub' }, '原生模块团队 · 实例隔离 · 独立审阅'))),
        h('div', { className: 'sa-top-actions' }, globalPill,
          button('刷新', () => run(refresh), busy, 'primary'),
          h('label', { className: 'sa-check' }, h('input', { type: 'checkbox', checked: autoRefresh, onChange: event => { if (current()) setAutoRefresh(event.target.checked); } }), ' 每 5 秒自动刷新'))),
      error ? h('div', { className: 'sa-alert sa-alert-error', role: 'alert' }, error) : null,
      notice ? h('div', { className: 'sa-muted', role: 'status' }, notice) : null,
      h('div', null,
        hero,
        ...(state.deferredWorkers ?? []).map(id => {
          const s = state.sessions.find(item => item.id === id);
          return h('div', { key: id, className: 'sa-alert' }, row(`${s?.displayName || s?.position || id} · 暂未连接`,
            '恢复时会话被占用，未发现该岗位有待处理分派。可先核对其他工作；需要此岗位时请在释放后重新连接。',
            button('重新连接岗位', () => run(async () => {
              await scopedRequest('/reconnect-worker', { rootId, sessionId: id });
              await refresh(); setNotice('岗位已连接，未重放原任务。');
            }), busy)));
        }),
        issuePanel,
        pausedBlock,
        stalledBlock,
        tabs,
        assetsPanel,
        workspaceTab === 'tools' ? h(ToolManager, { key: rootId, rootId, request: scopedRequest }) : null,
        dossierPanel,
        runtimeGrid,
        rawDetail,
        storagePanel)));
}

// The view tab is intentionally session-local. A single global registration
// made every conversation offer the dashboard. This presence probe runs in the
// session header, asks the setup route whether this session is (or can become)
// a slot-agents root, and only then publishes the view tab.
export function RootPresence({ sessionId, setActive }) {
  useEffect(() => {
    let stopped = false, timer;
    const controller = new AbortController();
    async function probe() {
      let active = false, retry = false;
      try {
        const setup = await request(`/setup?rootId=${encodeURIComponent(sessionId)}`, undefined, controller.signal);
        active = setup?.loaded === true || setup?.recoveryRequired === true || (setup?.eligible === true && setup?.slotAgents === true);
        // A blank session may still select the slot-agents preset later; keep
        // watching only that transitional case. Settled non-slot sessions stop.
        retry = !active && setup?.eligible === true;
      } catch (error) {
        if (error?.name === 'AbortError') return;
        retry = isPresenceRetryable(error);
      }
      if (stopped) return;
      setActive(active);
      if (retry) timer = setTimeout(probe, 5000);
    }
    probe();
    return () => { stopped = true; controller.abort(); clearTimeout(timer); };
  }, [sessionId, setActive]);
  return null;
}

export function apply(ctx) {
  clientContext = ctx;
  let viewInjection = null;
  const setActive = active => {
    if (active && viewInjection === null) {
      viewInjection = ctx.slots.inject('conversation.view', () => ctx.slots.register({
        name: 'conversation.view', id: 'slot-agents', order: 15, label: () => 'Slot Agents 工作台',
      }, ModuleView)) ?? (() => {});
    } else if (!active && viewInjection !== null) {
      const dispose = viewInjection;
      viewInjection = null;
      dispose();
    }
  };
  ctx.effect?.(() => () => { setActive(false); });
  ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions', id: 'slot-agents-presence', order: 30,
    inject: () => ({ setActive }),
  }, RootPresence));
}

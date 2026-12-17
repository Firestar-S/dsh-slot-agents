import { h, useEffect, useRef, useState } from './react.js';
import { saStatusLabel, saRoleLabel, saDeliveryPurposeLabel } from './zh-cn.js';
import { workbenchRequestTypeLabel } from './workbench.js';

// Human-only reader. request is the parent's already root-scoped capability;
// this view never fetches files, dereferences artifact paths, or sends to a model.
const dossierList = value => Array.isArray(value) ? value : [];
const dossierText = value => value == null ? '—' : String(value);
const dossierFieldLabels = {
  id: '标识', rootId: '根会话 ID', taskId: '任务 ID', callId: '调用 ID', instanceId: '实例 ID', sessionId: '会话 ID',
  ownerId: '负责人 ID', parentCallId: '父调用 ID', taskGroupIds: '任务组 ID', ledgerTaskIds: '台账任务 ID',
  callIds: '调用 ID 列表', instanceIds: '实例 ID 列表', state: '状态', status: '状态', finalStatus: '最终状态',
  createdAt: '创建时间', updatedAt: '更新时间', archivedAt: '归档时间', acceptedAt: '验收时间', finishedAt: '结束时间',
  completedAt: '完成时间', sentAt: '发送时间', confirmedAt: '确认时间', dispatchedAt: '派发时间', resolvedAt: '处理时间',
  provisional: '临时', dispatched: '已派发', archived: '已归档', objective: '目标', inputs: '输入', constraints: '约束',
  acceptanceCriteria: '验收标准', outputContract: '输出契约', moduleRef: '模块引用', definitionHash: '定义哈希',
  bindingsHash: '绑定哈希', contractHash: '契约哈希', acceptance: '验收', acceptanceReason: '验收说明',
  work: '执行工作', reviewFailure: '审查失败', cancellation: '取消记录', revision: '修订版', hash: '哈希',
  boundAgentId: '绑定代理 ID', definition: '定义', dispatch: '派发记录', signatures: '签名', history: '历史记录',
  result: '结果', role: '角色', agentId: '代理 ID', signerId: '签名人 ID', verdict: '结论', signers: '签名人',
  active: '有效', signed: '已签名', context: '上下文', operation: '操作', position: '岗位', steps: '步骤',
  executionTools: '执行工具', workId: '工作 ID', hireId: '聘用 ID', target: '目标对象', budget: '限额',
  assignment: '任务分配', from: '发送方', to: '接收方', type: '类型', kind: '类别', purpose: '用途', reason: '原因',
  evidence: '证据', options: '选项', decision: '决定', note: '说明', payload: '内容', header: '头部信息',
  version: '版本', messageId: '消息 ID', interactionId: '交互 ID', parentInteractionId: '父交互 ID',
  control: '任务控制', lifecycle: '任务生命周期', pausedAt: '暂停时间', pauseReason: '暂停原因', pausedBy: '暂停操作者',
  cancelledAt: '中止时间', cancelReason: '中止原因', cancelledBy: '中止操作者',
  causationId: '因果 ID', deadline: '截止时间', seq: '事件序号', sourceKind: '来源类型', time: '时间',
  turnId: '回合 ID', ended: '已结束', endedAt: '回合结束时间', untrusted: '不受信任', truncated: '已截断',
  totalCharacters: '原文字符数', totalTurns: '总回合数', totalIndexedEvents: '已索引事件总数', offset: '分页偏移量',
  nextOffset: '下一页偏移量', coverage: '覆盖范围', errors: '诊断', complete: '完整', incomplete: '不完整',
  attribution: '归属范围', code: '诊断代码', source: '来源', businessRecordsComplete: '业务记录完整',
  hostHistory: '宿主历史', ledger: '台账', activeTasks: '活跃任务', archivedTasks: '归档任务',
  taskHistory: '台账任务历史', hostTriggerReply: '宿主触发与回复历史', mode: '模式', backedUp: '已备份',
  exportedTurns: '已导出回合数', maxTurns: '回合数上限', maxEventsPerTurn: '每回合事件数上限',
  maxCharactersPerEvent: '每事件字符数上限', maxTotalCharacters: '总字符数上限',
  characterUnit: '字符计量单位', characterScope: '字符统计范围', textTruncated: '文本已截断',
};
const dossierDisplayCodes = {
  'user/message': '触发消息', 'assistant/message': '助手消息', 'tool/result': '工具结果',
  user: '用户', 'agent-message': '代理消息', scheduled: '计划任务', assistant: '助手', model: '模型', unknown: '未知',
  'single-task-turns-only': '仅单任务回合', 'single-task-recorded-turns-only': '仅已记录的单任务回合',
  'unicode-code-points': 'Unicode 码点', 'event-text': '事件文本',
  'not-connected': '未接入', 'references-only': '仅引用', 'host.history': '宿主历史', 'ledger.active': '活跃任务台账',
  'ledger.archive': '归档任务台账', 'ledger.association': '台账关联', 'ledger.history': '台账历史', ledger: '台账', registry: '调用注册表',
  MIXED_TASK_TURN_EXCLUDED: '已排除涉及多项任务的回合', NO_EXACT_EVENT_ASSOCIATIONS: '没有精确关联的事件',
  HOST_HISTORY_UNAVAILABLE: '宿主历史不可用', ROOT_CWD_UNAVAILABLE: '根会话工作目录不可用',
  EVENT_TEXT_TRUNCATED: '事件文本已截断', HISTORY_READ_FAILED: '读取历史失败', TURN_INDEX_UNAVAILABLE: '回合索引不可用',
  NO_EXACT_TURN_ASSOCIATIONS: '没有精确关联的回合', TURN_NOT_ENDED: '回合尚未结束', INVALID_EVENT_SEQUENCE: '事件序号无效',
  EVENT_BUDGET_EXCEEDED: '超过事件读取限额', EVENT_MISSING: '事件缺失', HISTORY_IDENTITY_MISMATCH: '历史标识不匹配',
  HISTORY_CWD_MISMATCH: '历史工作目录不匹配', MISSING_LINKED_CALL: '关联调用缺失', UNAVAILABLE: '不可用',
  INVALID_RESPONSE: '响应无效', READ_FAILED: '读取失败', AMBIGUOUS_INSTANCE_MEMBERSHIP: '无法明确实例归属',
  MISSING_LINKED_TASK: '关联任务缺失', MISSING_HISTORY: '历史记录缺失', TRIGGER_REPLY_NOT_CONNECTED: '未接入触发与回复历史',
  TOTAL_CHARACTER_BUDGET_EXCEEDED: '超过总字符数上限', TURN_BUDGET_EXCEEDED: '超过回合数上限',
};
const dossierRawFields = new Set(['inputs', 'outputContract', 'result', 'evidence', 'options', 'payload', 'target']);
const dossierCodeFields = new Set(['code', 'type', 'sourceKind', 'source', 'attribution', 'mode', 'hostHistory', 'characterUnit', 'characterScope']);
const dossierDisplayText = (value, field, raw) => {
  if (raw || value == null) return dossierText(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (['state', 'status', 'finalStatus', 'acceptance'].includes(field)) return saStatusLabel(value);
  if (field === 'role') return saRoleLabel(value);
  if (field === 'purpose') return saDeliveryPurposeLabel(value);
  if (dossierCodeFields.has(field) && Object.hasOwn(dossierDisplayCodes, value)) return `${dossierDisplayCodes[value]}（${value}）`;
  if (field === 'type') return workbenchRequestTypeLabel(value);
  if (field === 'note' && value === 'Artifacts are references, not backups; referenced content is not read or copied.') return '产物仅以引用形式呈现，并非备份；不会读取或复制引用内容。';
  return dossierText(value);
};
const dossierValue = (value, field, raw = false) => {
  if (value == null || typeof value !== 'object') return h('span', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, dossierDisplayText(value, field, raw));
  if (Array.isArray(value)) return value.length ? h('ol', null, ...value.map((item, index) => h('li', { key: index }, dossierValue(item, field, raw)))) : h('span', null, '未记录');
  return h('dl', null, ...Object.entries(value).map(([key, item]) => h('div', { key },
    h('dt', null, !raw && Object.hasOwn(dossierFieldLabels, key) ? dossierFieldLabels[key] : key),
    h('dd', null, dossierValue(item, key, raw || dossierRawFields.has(key))))));
};
const dossierFields = (value, keys) => dossierValue(Object.fromEntries(keys.filter(key => value?.[key] !== undefined).map(key => [key, value[key]])));
const dossierSection = (title, items, render) => h('details', { open: true }, h('summary', null, `${title} (${items.length})`), items.length ? items.map((item, index) => h('article', { key: item.id ?? index }, render(item))) : h('p', null, '当前选择范围内没有记录。'));
const dossierButton = (label, onClick, disabled) => h('button', { type: 'button', onClick, disabled }, label);

export function TaskDossier({ rootId, request, selector = {}, onError }) {
  const [, refresh] = useState(0);
  const sessionRef = useRef(null);
  const taskId = selector?.taskId, callId = selector?.callId;
  const key = JSON.stringify([rootId, taskId, callId]);
  if (!sessionRef.current || sessionRef.current.key !== key) {
    if (sessionRef.current) sessionRef.current.active = false;
    sessionRef.current = { key, request, active: true, data: null, error: '', loading: false, exporting: false, exported: null, read: 0, export: 0, history: null, historyLoading: false, historyError: '', historyRead: 0, reports: null, reportsLoading: false, reportsError: '', reportsRead: 0 };
  }
  const session = sessionRef.current;
  // Parent scoped wrappers may be recreated each render. Scope identity is the
  // root + selection; retain loaded data while always calling the latest wrapper.
  session.request = request;
  const alive = () => session.active && sessionRef.current === session;
  const notify = () => { if (alive()) refresh(value => value + 1); };
  const report = error => {
    if (!alive()) return;
    session.error = error?.message ?? String(error); notify();
    if (typeof onError === 'function') onError(error);
  };
  const query = () => {
    const valid = value => typeof value === 'string' && value.trim().length > 0;
    if (!valid(rootId)) throw new Error('请先选择根会话。');
    if ((!valid(taskId) && !valid(callId)) || taskId !== undefined && !valid(taskId) || callId !== undefined && !valid(callId)) throw new Error('请先选择任务或调用。');
    if (typeof session.request !== 'function') throw new Error('档案读取接口不可用。');
    return `rootId=${encodeURIComponent(rootId)}${taskId === undefined ? '' : `&taskId=${encodeURIComponent(taskId)}`}${callId === undefined ? '' : `&callId=${encodeURIComponent(callId)}`}`;
  };
  const read = async () => {
    if (!alive()) return;
    const token = ++session.read;
    session.loading = true; session.error = ''; notify();
    try {
      const result = await requestRead('/dossier');
      if (!alive() || token !== session.read) return;
      if (result?.format !== 'slot-agents/task-dossier' || result.version !== 1 || result.identity?.rootId !== rootId ||
          (result.identity.taskId ?? undefined) !== taskId || (result.identity.callId ?? undefined) !== callId) throw new Error('档案响应的标识或格式不匹配。');
      session.data = result;
    } catch (error) { if (token === session.read) report(error); }
    finally { if (alive() && token === session.read) { session.loading = false; notify(); } }
  };
  const requestRead = async (path, suffix = '') => {
    const params = query();
    const result = await session.request(`${path}?${params}${suffix}`);
    if (result?.error) throw new Error(typeof result.error === 'string' ? result.error : '档案请求失败。');
    return result;
  };
  const exportDossier = async (format, reportsOnly = false) => {
    if (!alive() || session.exporting) return;
    const token = ++session.export;
    session.exporting = true; session.error = ''; session.exported = null; notify();
    try {
      if (reportsOnly && !taskId) throw new Error('请选择要导出回合报告的用户任务。');
      const result = reportsOnly ? await session.request(`/task-reports-export?rootId=${encodeURIComponent(rootId)}&taskId=${encodeURIComponent(taskId)}&format=${format}`) : await requestRead('/dossier-export', `&format=${format}`);
      if (!alive() || token !== session.export) return;
      if (typeof result?.content !== 'string' || typeof result.filename !== 'string' || typeof result.mediaType !== 'string') throw new Error('导出响应无效。');
      session.exported = result;
      // Only reached from an explicit click, never from render/effects. Keep text
      // available even where browser download APIs are missing or fail.
      if (typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' &&
          typeof URL.revokeObjectURL === 'function' && typeof document !== 'undefined' && typeof document.createElement === 'function' &&
          typeof document.body?.appendChild === 'function') {
        let url, anchor;
        try {
          anchor = document.createElement('a');
          if (typeof anchor.click !== 'function' || typeof anchor.remove !== 'function') return;
          url = URL.createObjectURL(new Blob([result.content], { type: result.mediaType }));
          anchor.href = url; anchor.download = result.filename; anchor.hidden = true;
          document.body.appendChild(anchor); anchor.click();
        } finally { if (anchor && typeof anchor.remove === 'function') anchor.remove(); if (url) URL.revokeObjectURL(url); }
      }
    } catch (error) { if (token === session.export) report(error); }
    finally { if (alive() && token === session.export) { session.exporting = false; notify(); } }
  };
  const readHistory = async (offset = 0) => {
    if (!alive() || session.historyLoading) return;
    const token = ++session.historyRead;
    session.historyLoading = true; session.historyError = ''; notify();
    try {
      if (typeof rootId !== 'string' || !rootId.trim()) throw new Error('请先选择根会话。');
      if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('请选择所属用户任务后读取原始任务事件。');
      if (typeof session.request !== 'function') throw new Error('档案读取接口不可用。');
      const result = await session.request(`/task-history?rootId=${encodeURIComponent(rootId)}&taskId=${encodeURIComponent(taskId)}&offset=${offset}&limit=20`);
      if (!alive() || token !== session.historyRead) return;
      if (result?.error) throw new Error(typeof result.error === 'string' ? result.error : '读取原始任务事件失败。');
      if (result?.taskId !== taskId || !Array.isArray(result.events) || result.offset !== offset ||
          result.coverage?.attribution !== 'single-task-turns-only' ||
          !(result.nextOffset === null || Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset)) throw new Error('原始任务事件响应的标识或格式不匹配。');
      session.history = { ...result, events: offset === 0 ? result.events : [...(session.history?.events ?? []), ...result.events] };
    } catch (error) {
      if (alive() && token === session.historyRead) {
        session.historyError = error?.message ?? String(error); notify();
        if (typeof onError === 'function') onError(error);
      }
    } finally { if (alive() && token === session.historyRead) { session.historyLoading = false; notify(); } }
  };
  const readReports = async (offset = 0) => {
    if (!alive() || session.reportsLoading) return;
    const token = ++session.reportsRead;
    session.reportsLoading = true; session.reportsError = ''; notify();
    try {
      if (typeof rootId !== 'string' || !rootId.trim()) throw new Error('请先选择根会话。');
      if (typeof taskId !== 'string' || !taskId.trim()) throw new Error('请选择所属用户任务后读取任务回合报告。');
      if (typeof session.request !== 'function') throw new Error('档案读取接口不可用。');
      const result = await session.request(`/task-reports?rootId=${encodeURIComponent(rootId)}&taskId=${encodeURIComponent(taskId)}&offset=${offset}&limit=5`);
      if (!alive() || token !== session.reportsRead) return;
      if (result?.error) throw new Error(typeof result.error === 'string' ? result.error : '读取任务回合报告失败。');
      const validCoverage = coverage => typeof coverage?.complete === 'boolean' && Array.isArray(coverage.errors);
      if (result?.taskId !== taskId || !Array.isArray(result.reports) || !validCoverage(result.coverage) ||
          !Number.isSafeInteger(result.totalTurns) || result.totalTurns < 0 ||
          !(result.nextOffset === null || Number.isSafeInteger(result.nextOffset) && result.nextOffset > offset) ||
          result.reports.some(turn => !turn || !(turn.turnId === null || typeof turn.turnId === 'string' || typeof turn.turnId === 'number' && Number.isFinite(turn.turnId)) ||
            !(turn.ended === null || typeof turn.ended === 'boolean') ||
            !(turn.endedAt === null || typeof turn.endedAt === 'string' || typeof turn.endedAt === 'number' && Number.isFinite(turn.endedAt)) ||
            !Array.isArray(turn.triggers) || !Array.isArray(turn.replies) || !validCoverage(turn.coverage) ||
            !(turn.toolsAfterLastReply === null || typeof turn.toolsAfterLastReply === 'boolean'))) throw new Error('任务回合报告响应的标识或格式不匹配。');
      const previous = offset === 0 ? null : session.reports;
      session.reports = { ...result,
        reports: [...(previous?.reports ?? []), ...result.reports],
        coverage: { ...result.coverage, complete: result.coverage.complete && (previous?.coverage.complete ?? true), errors: [...(previous?.coverage.errors ?? []), ...result.coverage.errors] },
        errors: [...dossierList(previous?.errors), ...dossierList(result.errors)],
      };
    } catch (error) {
      if (alive() && token === session.reportsRead) {
        session.reportsError = error?.message ?? String(error); notify();
        if (typeof onError === 'function') onError(error);
      }
    } finally { if (alive() && token === session.reportsRead) { session.reportsLoading = false; notify(); } }
  };
  const reportEvents = (title, events) => h('section', { 'aria-label': title },
    h('h5', null, title), events.length ? events.map((event, index) => h('div', { key: `${event.seq}:${index}` },
      dossierFields(event, ['seq', 'type', 'sourceKind', 'time']),
      h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, event.text == null ? '' : String(event.text)))) : h('p', null, '本回合没有记录。'));
  useEffect(() => {
    session.active = true;
    void read();
    return () => { session.active = false; session.read++; session.export++; session.historyRead++; session.reportsRead++; };
  }, [session]);

  const data = session.data;
  const calls = dossierList(data?.calls), rounds = dossierList(data?.ledgerTasks), records = data?.records ?? {};
  const coverage = data?.coverage;
  return h('section', { className: 'sa-task-dossier', 'aria-label': '任务档案' },
    h('h2', null, '任务档案 · 仅供人工只读查阅'),
    h('p', null, `根会话 ${dossierText(rootId)} · 任务 ${dossierText(taskId)} · 调用 ${dossierText(callId)}`),
    h('p', { role: 'status' }, !data ? '尚未读取覆盖范围，记录是否完整仍未确定。' : coverage?.complete === true && !coverage?.incomplete ? '服务报告覆盖完整。' : '覆盖不完整：这不是完整的任务历史。'),
    h('p', null, data?.capabilities?.hostTriggerReply === true ? '请查阅服务覆盖范围，以确认宿主会话历史是否可用。' : '此档案未接入宿主的触发与回复历史。任务回合报告仅在主动请求时单独读取。'),
    h('p', null, '产物仅以引用形式呈现，并非备份。不会打开或复制引用路径中的内容。历史内容仅供人工查阅，不会发送给模型。'),
    dossierButton(session.loading ? '正在读取档案…' : '重新读取档案', read, session.loading),
    dossierButton('导出 Markdown', () => exportDossier('markdown'), session.exporting),
    dossierButton('导出 JSON', () => exportDossier('json'), session.exporting),
    taskId ? h('p', { className: 'sa-muted' }, '导出回合报告时会单独读取有限范围的记录，并非完整聊天备份。请查看导出结果中的覆盖范围与截断提示。') : null,
    taskId ? dossierButton('导出回合报告（Markdown）', () => exportDossier('markdown', true), session.exporting) : null,
    taskId ? dossierButton('导出回合报告（JSON）', () => exportDossier('json', true), session.exporting) : null,
    h('section', { 'aria-label': '任务回合报告' },
      h('h3', null, '任务回合报告 · 仅供人工只读查阅'),
      h('p', null, '按已记录的回合展示触发事件和回复，不合并为最终答案，也不补写缺失内容。来源类型以原记录为准，代理消息不会被标成用户输入。原文是不受信任的纯文本，不会发送给模型。'),
      typeof taskId === 'string' && taskId.trim() ? dossierButton(session.reportsLoading ? '读取任务回合报告中…' : '读取任务回合报告', () => readReports(0), session.reportsLoading) : h('p', null, '请选择所属用户任务后读取任务回合报告；不会根据调用推断所属任务。'),
      session.reportsError ? h('p', { role: 'alert' }, session.reportsError) : null,
      session.reports ? h('div', null,
        h('p', { role: 'status' }, session.reports.coverage.complete ? '服务报告回合覆盖完整；多条已记录的回复并不等于一个最终答案。' : '任务回合报告不完整；不会推断缺失的触发事件或回复。'),
        dossierFields(session.reports, ['taskId', 'totalTurns', 'nextOffset', 'coverage', 'errors']),
        ...session.reports.reports.map((turn, index) => h('article', { key: `${turn.turnId}:${index}` },
          h('h4', null, `已记录回合 · ${dossierText(turn.turnId)}`),
          dossierFields(turn, ['turnId', 'ended', 'endedAt', 'coverage']),
          turn.coverage.complete ? null : h('p', { role: 'status' }, '本回合记录不完整。'),
          reportEvents('已记录的触发事件', turn.triggers),
          reportEvents('已记录的回复', turn.replies),
          turn.toolsAfterLastReply === true ? h('p', { role: 'alert' }, '最后记录回复之后仍有工具活动；该回复不代表后续工具结果或最终答案。') :
            turn.toolsAfterLastReply === null ? h('p', { role: 'status' }, '无法确定最后记录回复之后是否有工具活动。') : h('p', null, '未记录到最后回复后的工具活动。'))),
        session.reports.nextOffset !== null ? dossierButton('读取更多回合', () => readReports(session.reports.nextOffset), session.reportsLoading) : null) : null),
    h('section', { 'aria-label': '原始任务事件' },
      h('h3', null, '原始任务事件 · 仅供人工只读查阅'),
      h('p', null, '只显示明确归属单一任务的回合。涉及多项任务的回合会被排除，因此记录可能不完整。原文是不受信任的纯文本，不代表配对的触发与回复，不会发送给模型。'),
      typeof taskId === 'string' && taskId.trim() ? dossierButton(session.historyLoading ? '读取中…' : '读取原始任务事件', () => readHistory(0), session.historyLoading) : h('p', null, '请选择所属用户任务后读取原始任务事件；不会根据调用推断所属任务。'),
      session.historyError ? h('p', { role: 'alert' }, session.historyError) : null,
      session.history ? h('div', null,
        h('p', { role: 'status' }, session.history.coverage.complete === true ? '服务报告单任务回合覆盖完整；已排除涉及多项任务的回合，事件并不表示配对的触发与回复。' : '原始任务历史不完整；不包含涉及多项任务的回合。'),
        dossierFields(session.history, ['taskId', 'offset', 'totalIndexedEvents', 'nextOffset', 'coverage', 'note']),
        ...session.history.events.map((event, index) => h('article', { key: `${event.seq}:${index}` },
          dossierFields(event, ['seq', 'type', 'time', 'untrusted']),
          h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, dossierText(event.text)))),
        session.history.nextOffset !== null ? dossierButton('继续读取原始任务事件', () => readHistory(session.history.nextOffset), session.historyLoading) : null) : null),
    session.error ? h('p', { role: 'alert' }, session.error) : null,
    data ? h('div', null,
      h('details', { open: true }, h('summary', null, '覆盖范围与限制'), dossierValue(coverage), dossierValue(data.capabilities)),
      dossierSection('任务组', dossierList(data.tasks), task => dossierFields(task, ['id', 'state', 'createdAt', 'archivedAt', 'provisional', 'dispatched', 'callIds', 'instanceIds'])),
      dossierSection('需求与契约', calls, call => h('div', null, h('h3', null, dossierText(call.id)), dossierFields(call, ['objective', 'inputs', 'constraints', 'acceptanceCriteria', 'outputContract', 'moduleRef', 'definitionHash', 'bindingsHash', 'contractHash']))),
      dossierSection('模块调用', calls, call => dossierFields(call, ['id', 'instanceId', 'ownerId', 'parentCallId', 'taskGroupIds', 'taskId', 'ledgerTaskIds', 'status', 'acceptance', 'acceptanceReason', 'acceptedAt', 'createdAt', 'updatedAt', 'finishedAt', 'work', 'reviewFailure', 'cancellation'])),
      dossierSection('内部工作轮次', rounds, round => h('div', null, h('h3', null, dossierText(round.id)), dossierFields(round, ['id', 'ownerId', 'revision', 'hash', 'status', 'boundAgentId', 'definition', 'dispatch', 'createdAt', 'updatedAt', 'completedAt', 'archived', 'finalStatus', 'archivedAt', 'cancellation']))),
      dossierSection('签名与修订历史', rounds, round => h('div', null, h('h3', null, dossierText(round.id)), dossierFields(round, ['signatures', 'history']))),
      h('details', { open: true }, h('summary', null, '输出、证据与产物引用'), dossierValue(data.artifacts),
        ...calls.map(call => h('div', { key: call.id }, h('h3', null, dossierText(call.id)), dossierFields(call, ['result']))),
        ...rounds.map(round => h('div', { key: round.id }, h('h3', null, dossierText(round.id)), dossierFields(round, ['result'])))),
      dossierSection('相关请求', dossierList(records.requests), dossierValue),
      dossierSection('相关交付', dossierList(records.deliveries), dossierValue),
      dossierSection('相关交互（不等于宿主触发历史）', dossierList(records.interactions), dossierValue)) : null,
    session.exported ? h('details', { open: true }, h('summary', null, `可复制的导出内容 · ${session.exported.filename}`),
      session.exported.coverage ? h('section', { 'aria-label': '回合报告导出覆盖范围' },
        h('p', { role: 'status' }, session.exported.coverage.complete === true ? '回合报告导出覆盖完整。' : '回合报告导出覆盖不完整。'),
        dossierValue(session.exported.coverage)) : null,
      h('p', null, '若未开始下载，可复制下方纯文本。导出内容保留原始格式和字段。'),
      h('textarea', { 'aria-label': '档案导出内容', readOnly: true, value: session.exported.content, rows: 14 })) : null);
}

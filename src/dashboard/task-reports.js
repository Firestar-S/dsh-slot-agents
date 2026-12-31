// Read-only, exact-indexed Host observations; never inferred final answers or pairs.
const taskReportsToolTypes = new Set(['tool/result', 'tool/call']);
const taskReportsMessageTypes = new Set(['user/message', 'assistant/message']);
const taskReportsScalar = value => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) ? value : null;
const taskReportsCoverage = errors => ({ complete: errors.length === 0, errors });

function taskReportsText(message, maximum) {
  let text = '', truncated = false, characters = 0;
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type !== 'text' || typeof block.text !== 'string') continue;
    const next = `${text ? '\n' : ''}${block.text}`;
    for (const character of next) {
      if (characters === maximum) { truncated = true; break; }
      text += character; characters++;
    }
  }
  return { text, truncated };
}

/** Pagination is by recorded turn, not events. Content is untrusted Host text.
 * `latest` reads the last page; gaps record mixed-task turns that cannot be
 * attributed to one task and therefore cannot be shown as this task's dialogue. */
export async function readTaskReports(query, root, taskId, { offset = 0, limit = 5, latest = false, maxEventsPerTurn = 100, maxCharactersPerEvent = 12000 } = {}) {
  if (typeof root?.id !== 'string' || !root.id.trim() || !root.context?.state || !Array.isArray(root.context.state.tasks)) throw new Error('找不到根会话');
  if (typeof taskId !== 'string' || !root.context.state.tasks.some(task => task?.id === taskId)) throw new Error('此根会话中没有该用户任务');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('报告分页参数无效');
  if (typeof latest !== 'boolean') throw new Error('报告分页参数无效');
  if (!Number.isSafeInteger(maxEventsPerTurn) || maxEventsPerTurn < 1 || maxEventsPerTurn > 1000 || !Number.isSafeInteger(maxCharactersPerEvent) || maxCharactersPerEvent < 1 || maxCharactersPerEvent > 100000) throw new Error('报告读取限额无效');
  const errors = [], reports = [], gaps = [], eligible = [];
  const allTurns = Array.isArray(root.context.state.turns) ? root.context.state.turns : [];
  if (!Array.isArray(root.context.state.turns)) errors.push({ code: 'TURN_INDEX_UNAVAILABLE' });
  allTurns.forEach((turn, index) => {
    if (!Array.isArray(turn?.taskIds) || !turn.taskIds.includes(taskId)) return;
    if (turn.taskIds.length !== 1) {
      const gap = { index, turnId: taskReportsScalar(turn.id), at: taskReportsScalar(turn.endedAt), reason: 'MIXED_TASK_TURN_EXCLUDED' };
      gaps.push(gap); errors.push({ code: 'MIXED_TASK_TURN_EXCLUDED', turnId: gap.turnId });
      return;
    }
    eligible.push({ turn, index });
  });
  if (!eligible.length) errors.push({ code: 'NO_EXACT_TURN_ASSOCIATIONS' });
  const effectiveOffset = latest ? Math.max(0, eligible.length - limit) : offset;
  const page = eligible.slice(effectiveOffset, effectiveOffset + limit);
  const nextOffset = effectiveOffset + limit < eligible.length ? effectiveOffset + limit : null;
  const expectedCwd = root.agent?.session?.header?.cwd;
  const readable = typeof query?.readEvent === 'function';
  if (!readable) errors.push({ code: 'HOST_HISTORY_UNAVAILABLE' });
  if (typeof expectedCwd !== 'string' || !expectedCwd) errors.push({ code: 'ROOT_CWD_UNAVAILABLE' });
  for (const { turn, index } of page) {
    const turnErrors = [], triggers = [], replies = [];
    const turnId = taskReportsScalar(turn.id);
    let toolSeen = false, lastReplySeq = null, lastToolSeq = null;
    const fail = (code, seq) => turnErrors.push({ code, ...(seq === undefined ? {} : { seq }) });
    if (turn.ended !== true) fail('TURN_NOT_ENDED');
    if (!Array.isArray(turn.seqs) || !turn.seqs.length) fail('NO_EXACT_EVENT_ASSOCIATIONS');
    const indexed = Array.isArray(turn.seqs) ? turn.seqs : [];
    if (indexed.some(seq => !Number.isSafeInteger(seq) || seq < 0)) fail('INVALID_EVENT_SEQUENCE');
    const seqs = [...new Set(indexed.filter(seq => Number.isSafeInteger(seq) && seq >= 0))].sort((a, b) => a - b);
    if (seqs.length > maxEventsPerTurn) fail('EVENT_BUDGET_EXCEEDED');
    if (!readable) fail('HOST_HISTORY_UNAVAILABLE');
    if (typeof expectedCwd !== 'string' || !expectedCwd) fail('ROOT_CWD_UNAVAILABLE');
    if (readable && typeof expectedCwd === 'string' && expectedCwd) for (const seq of seqs.slice(0, maxEventsPerTurn)) {
      let observed;
      try { observed = await query.readEvent({ sessionId: root.id, seq, before: 0, after: 0 }); }
      catch { fail('HISTORY_READ_FAILED', seq); continue; }
      if (!observed?.target) { fail('EVENT_MISSING', seq); continue; }
      if (observed.session?.id !== root.id || observed.target.seq !== seq) { fail('HISTORY_IDENTITY_MISMATCH', seq); continue; }
      if (observed.session.cwd !== expectedCwd) { fail('HISTORY_CWD_MISMATCH', seq); continue; }
      const event = observed.target;
      if (taskReportsToolTypes.has(event.type)) { toolSeen = true; lastToolSeq = seq; continue; }
      if (!taskReportsMessageTypes.has(event.type)) continue;
      const message = event.data?.message ?? event.data;
      const source = message?.source ?? event.data?.source;
      if (event.type === 'user/message' && source?.kind === 'slot-agents-recall') continue;
      const content = Array.isArray(message?.content) ? message.content : [];
      const hasToolCall = event.type === 'assistant/message' && content.some(block => block?.type === 'tool-call');
      if (hasToolCall) { toolSeen = true; lastToolSeq = seq; }
      const { text, truncated } = taskReportsText(message, maxCharactersPerEvent);
      if (truncated) fail('EVENT_TEXT_TRUNCATED', seq);
      // Tool-only assistant messages are not prose replies. No tool payload is copied.
      if (event.type === 'assistant/message' && !text) continue;
      const item = { seq, type: event.type, sourceKind: typeof source?.kind === 'string' ? source.kind : 'unknown', text, time: taskReportsScalar(event.time) };
      if (event.type === 'user/message') triggers.push(item);
      else { replies.push(item); lastReplySeq = seq; }
    }
    const toolsAfterLastReply = lastReplySeq === null ? null : lastToolSeq !== null && lastToolSeq >= lastReplySeq ? true : turnErrors.length ? null : false;
    reports.push({ label: 'recorded-turn', index, turnId, ended: typeof turn.ended === 'boolean' ? turn.ended : null, endedAt: taskReportsScalar(turn.endedAt), triggers, replies, toolSeen, toolsAfterLastReply, coverage: taskReportsCoverage(turnErrors), errors: turnErrors });
    errors.push(...turnErrors.map(error => ({ ...error, turnId })));
  }
  return { taskId, offset: effectiveOffset, reports, gaps, nextOffset, totalTurns: eligible.length,
    coverage: { ...taskReportsCoverage(errors), complete: errors.length === 0 && nextOffset === null, attribution: 'single-task-recorded-turns-only' }, errors };
}

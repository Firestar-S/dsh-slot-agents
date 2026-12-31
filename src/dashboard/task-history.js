// Exact task-attributed Host history. No workspace-wide search or model injection.
const historyText = event => {
  const content = event?.data?.message?.content ?? event?.data?.content ?? [];
  return content.filter(block => block.type === 'text').map(block => block.text).join('\n');
};
const historyTypes = new Set(['user/message', 'assistant/message', 'tool/result']);
export async function readAttributedTaskHistory(query, root, taskId, { offset = 0, limit = 20 } = {}) {
  const task = root.context?.state?.tasks?.find(item => item.id === taskId);
  if (!task) throw new Error('此根会话中没有该用户任务');
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error('历史事件分页参数无效');
  const turns = (root.context.state.turns ?? []).filter(turn => turn.taskIds?.includes(taskId));
  // Mixed-task turns cannot be assigned to one task without finer provenance.
  const mixed = turns.filter(turn => turn.taskIds.length !== 1);
  const seqs = [...new Set(turns.filter(turn => turn.taskIds.length === 1).flatMap(turn => turn.seqs ?? []))].filter(Number.isSafeInteger).sort((a, b) => a - b);
  const errors = mixed.map(turn => ({ code: 'MIXED_TASK_TURN_EXCLUDED', turnId: turn.id }));
  if (!seqs.length) errors.push({ code: 'NO_EXACT_EVENT_ASSOCIATIONS' });
  if (typeof query?.readEvent !== 'function') return { taskId, events: [], offset, totalIndexedEvents: seqs.length, coverage: { complete: false, attribution: 'single-task-turns-only', errors: [...errors, { code: 'HOST_HISTORY_UNAVAILABLE' }] }, nextOffset: null };
  const expected = root.agent?.session?.header?.cwd;
  if (typeof expected !== 'string' || !expected) return { taskId, events: [], offset, totalIndexedEvents: seqs.length, nextOffset: null,
    coverage: { complete: false, attribution: 'single-task-turns-only', errors: [...errors, { code: 'ROOT_CWD_UNAVAILABLE' }] } };
  const events = [];
  for (const seq of seqs.slice(offset, offset + limit)) {
    try {
      const observed = await query.readEvent({ sessionId: root.id, seq, before: 0, after: 0 });
      if (observed.session?.id !== root.id || observed.target?.seq !== seq) throw new Error('历史事件标识不匹配');
      if (observed.session.cwd !== expected) throw new Error('历史事件工作区不匹配');
      const event = observed.target;
      if (!historyTypes.has(event.type)) continue;
      if (event.type === 'user/message' && (event.data?.message?.source ?? event.data?.source)?.kind === 'slot-agents-recall') continue;
      const chars = Array.from(historyText(event)), truncated = chars.length > 12000;
      if (truncated) errors.push({ code: 'EVENT_TEXT_TRUNCATED', seq });
      events.push({ seq, type: event.type, time: event.time ?? null, text: chars.slice(0, 12000).join(''), truncated, totalCharacters: chars.length, untrusted: true });
    } catch { errors.push({ code: 'HISTORY_READ_FAILED', seq }); }
  }
  const nextOffset = offset + limit < seqs.length ? offset + limit : null;
  return { taskId, events, offset, totalIndexedEvents: seqs.length, nextOffset,
    coverage: { complete: errors.length === 0 && nextOffset === null, attribution: 'single-task-turns-only', errors },
    note: '仅显示精确索引的事件，不推断触发与回复的配对关系。排除涉及多项任务的回合，内容不会发送给模型。' };
}

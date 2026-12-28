import { CALL_TERMINAL } from '../core/taxonomy.js';

// Rebuild from authoritative facts. A suggestion never authorizes a mutation.
export function workIssues(rootId, record, facts, supervision = []) {
  const issues = [];
  const calls = new Map((record.moduleCalls ?? []).map(c => [c.id, c]));
  const add = (kind, owner, title, next, target = {}) => issues.push({ kind, owner, title, next, ...target });
  if (!record.enabled) {
    add('disabled', '管理员', '团队已禁用', '检查团队配置。恢复操作不会重新启用团队。');
    return issues;
  }
  if (!record.paused) {
    const waits = new Map(supervision.filter(s => s.hostWait).map(s => [s.callId, s.hostWait]));
    for (const c of calls.values()) {
      if (CALL_TERMINAL.has(c.status)) continue;
      const wait = waits.get(c.id);
      if (c.status === 'paused') {
        add('paused', c.ownerId === rootId ? '你' : '上级团队', '工作已暂停', '先查看工作记录和在途执行，再决定是否继续。恢复调用不会重放已发送的工作。', { callId: c.id });
      } else if (wait) {
        add('retry', '系统', wait.phase === 'model-backoff' ? '正在等待模型重试' : '正在重试模型请求',
          `第 ${wait.retry} 次重试${wait.maxRetries ? `，上限 ${wait.maxRetries} 次` : ''}。无需重复派发。`, { callId: c.id });
      }
    }
    const pending = (record.requests ?? []).filter(r => r.to === rootId && r.status === 'open').length;
    if (pending) add('request', '你', `${pending} 项请求等待决定`, '在「运行工作台 → 请求 · 待处理决定」中答复。等待答复不代表执行失败。');
    return issues;
  }
  if (!facts || facts.orphanFacts.some(f => !['active-call-without-pending-work', 'orphan-delivery'].includes(f.type))) {
    add('registry', '管理员', '无法核实工作归属或队列记录', '保留现场，查看恢复依据并核对记录；修复前不要重新派发。');
    return issues;
  }
  if (/pool .*exhausted|codex API request failed|model request failed|rate.limit/i.test(record.pauseReason ?? '')) {
    add('resource', '你', '模型请求失败', '先检查模型配置、网络和服务可用性。修复服务不会解决历史执行结果的不确定性。');
  }
  if (facts.canResumeQueued) {
    add('safe', '你', '可解除故障暂停', '先确认故障原因已经消除。仅继续未发送的工作，不重试失败步骤，也不验证模型连通性。', { decision: 'resume-queued' });
    return issues;
  }
  const grouped = new Map();
  const collect = (id, deliveryId) => {
    let call = calls.get(id);
    if (id && !call) return false;
    if (!call || CALL_TERMINAL.has(call.status)) {
      if (!deliveryId) return false;
      add('delivery', '你', '单独派发的工作尚未确认', '核对已有产物和外部任务。结束追踪不会撤销操作。', { deliveryId, decision: 'abandon-delivery' });
      return true;
    }
    const seen = new Set();
    while (call.ownerId !== rootId) {
      if (seen.has(call.id)) return false;
      seen.add(call.id);
      call = calls.get(call.parentCallId);
      if (!call || CALL_TERMINAL.has(call.status)) return false;
    }
    const ids = grouped.get(call.id) ?? new Set();
    if (deliveryId) ids.add(deliveryId);
    grouped.set(call.id, ids);
    return true;
  };
  const known = new Set(facts.unconfirmedDeliveries.map(d => d.deliveryId));
  const targets = [...facts.unconfirmedDeliveries, ...facts.orphanFacts.filter(f => !known.has(f.deliveryId))];
  if (!targets.length || targets.some(t => !collect(t.callId, t.deliveryId))) {
    return [{ kind: 'unknown', owner: '管理员', title: '无法确认应处理哪项工作', next: '保存恢复依据，检查上级任务和在途执行。请勿重复派发。' }];
  }
  for (const [callId, ids] of grouped) {
    add('uncertain', '你', ids.size ? `${ids.size} 项执行结果待核实` : '工作没有可继续的执行记录',
      '先核对已有产物和外部操作。仅在决定不再等待时结束整项工作及未完成的子工作；不会回滚、重做或标记成功。',
      { callId, deliveryIds: [...ids], decision: 'abandon-call' });
  }
  return issues;
}

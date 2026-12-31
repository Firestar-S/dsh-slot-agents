import { randomUUID } from 'node:crypto';
import { sha256 } from '../store/canonical.js';
import { inspectRecovery } from './module-recovery.js';
import { retryEvidence } from './retry-evidence.js';

// Human-only, serialized by the dashboard. Never move an old delivery back to queued.
const previews = new WeakMap();
function check(ok, message) { if (!ok) throw new Error(message); }

function target(runtime, root, deliveryId) {
  const r = root.record;
  check(r.enabled && r.paused && !r.userPaused, '仅支持故障暂停中的团队；请先核对手动暂停设置。');
  const facts = inspectRecovery({ ...root, members: runtime.members });
  check(!facts.orphanFacts.length && facts.unconfirmedDeliveries.length === 1 && facts.unconfirmedDeliveries[0].deliveryId === deliveryId,
    '存在其他未确认工作或记录已变化，请刷新并核对恢复依据。');
  const old = r.deliveries.find(d => d.id === deliveryId), a = old.assignment;
  check(old.state === 'unconfirmed' && a?.purpose === 'execute' && !a.submissionOnly && !a.correctionTool && old.payload && old.envelope,
    '只可重试已经停止、尚未提交结果的执行岗位步骤。');
  const call = root.registry.callRecord(old.callId);
  check(call.ownerId === root.id && ['paused','running'].includes(call.status) && !call.isolation &&
    root.registry.instance(call.instanceId).activeCallIds.includes(call.id), '原工作不再活动，不能重新派发。');
  check(!r.deliveries.some(d => d.state === 'queued') && !r.requests.some(q => q.status === 'open' && q.assignment?.callId === call.id),
    '还有待发送的分派或待答复请求，请先核对工作记录。');
  const owners = root.context.state.tasks.filter(t => t.callIds?.includes(call.id));
  check(!owners.some(t => t.state === 'archived' || t.control?.pausedAt || t.control?.cancelledAt), '关联任务已归档、暂停或取消。');
  const worker = runtime.members.get(old.sessionId), task = root.ledger.getTask(a.taskId);
  check(worker?.rootId === root.id && worker.role === 'Agent' && worker.instanceId === call.instanceId && worker.position === a.position &&
    !worker.busy && !worker.row?.disposed && worker.row?.agent?.status === 'idle' && (!worker.callId || worker.callId === call.id),
    '原岗位未连接或尚未空闲，请先检查岗位状态。');
  check(task.status === 'running' && task.dispatch?.agentId === worker.id && task.hash === a.hash && task.revision === a.revision &&
    task.ownerId === old.envelope.header.from.id && call.assignments?.some(item => item.taskId === task.id && item.workerId === worker.id),
    '原审签任务或执行人已变化，不能复用原分派。');
  const fingerprint = sha256({ old, call, owners, queued: facts.queuedCalls, reason: r.pauseReason ?? null });
  return { old, call, worker, fingerprint, queuedCount: facts.queuedCalls.length };
}

export async function retryStep(runtime, root, args, confirm, readEvidence = retryEvidence) {
  const { deliveryId, token } = args;
  const preview = previews.get(root);
  if (confirm) {
    check(preview && preview.token === token && preview.deliveryId === deliveryId, '请重新检查本步骤并确认。');
    previews.delete(root);
  }
  const { old, call, worker, fingerprint, queuedCount } = target(runtime, root, deliveryId);
  const evidence = await readEvidence(runtime, worker, old);
  check(evidence.ok, evidence.reason);
  const version = sha256({ fingerprint, evidence });
  const recheck = () => check(runtime.roots.get(root.id) === root && target(runtime, root, deliveryId).fingerprint === fingerprint &&
    (!confirm || (preview.version === version && preview.expiresAt > Date.now())), '工作状态已变化或确认已过期，请重新检查。');
  recheck();
  if (!confirm) {
    const key = randomUUID();
    previews.set(root, { deliveryId, token: key, version, expiresAt: Date.now() + 120000 });
    return { token: key, queuedCount, label: `${worker.displayName || worker.position} · ${String(call.objective).slice(0, 120)}` };
  }
  await runtime.prepareTools(root, worker, call.id);
  await runtime.applyNativeToolScope(root, worker, call);
  const latest = await readEvidence(runtime, worker, old);
  check(latest.ok && sha256(latest) === sha256(evidence), '岗位执行记录已变化，请重新检查。');
  recheck();
  const r = root.record;
  const next = runtime.enqueue(root, worker, old.assignment, old.payload, old.kind, old.envelope.header.from);
  next.retryOf = old.id;
  old.state = 'cancelled'; old.cancelledAt = Date.now(); old.supersededBy = next.id;
  if (call.status === 'paused') root.registry.transition(call.id, root.id, 'running');
  delete call.stall; delete call.stallAdvisedAt; delete call.prePauseStatus;
  if (r.paused && root.monitor.resetRunning) root.monitor.resetRunning();
  else root.monitor.resetStall(call);
  (r.stepRetries ??= []).push({ at: Date.now(), callId: call.id, previous: old.id, deliveryId: next.id, userConfirmed: true, version });
  r.paused = false; r.pauseReason = null; r.pauseNotice = null;
  try {
    await runtime.save(root);
    // Do not drain the call queue here. The original call still owns its slot.
    await runtime.flushQueuedDeliveries(root);
    check(next.state === 'sent' && worker.deliveryId === next.id, '未能确认新分派');
  } catch {
    r.paused = true; r.pauseReason = '重试交接未确认，请检查岗位记录，不要重复发送。';
    if (next.state === 'sent') next.state = 'unconfirmed';
    await runtime.save(root);
    throw new Error(r.pauseReason);
  }
  return { summary: '已向原岗位重新发送本步骤，尚未确认完成。同组后续工作仍按原顺序排队。', deliveryId: next.id };
}

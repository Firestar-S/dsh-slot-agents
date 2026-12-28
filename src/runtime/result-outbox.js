// One attempt per call per open root, including synchronous re-entry and
// overlapping saves. A throw leaves the notice pending for the next open.
const attempted = new WeakMap();

/** Flush only the snapshot that actually committed, never newer live results.
 * Return true to checkpoint the outcome (and send's context updates) directly
 * through ModuleStore. Host acceptance and that checkpoint are not atomic:
 * a crash between them can replay a notice by callId, never the business call.
 * Legacy {callId, result} entries were already sent; never infer pending work. */
export function flushResultNotices(root, send, committed = root.store.record) {
  if (!root.coordinator?.row || !committed.notifications?.some(item => item.state === 'pending')) return false;
  const seen = attempted.get(root) ?? new Set();
  attempted.set(root, seen);
  const live = new Map(root.record.notifications.map(item => [item.callId, item]));
  const calls = new Map(committed.moduleCalls.map(call => [call.id, call]));
  let changed = false;
  for (const { state, callId, senderId } of committed.notifications) {
    const notice = live.get(callId);
    if (state !== 'pending' || notice?.state !== 'pending' || seen.has(callId)) continue;
    const call = calls.get(callId);
    if (call?.status !== 'succeeded' || !call.result) continue;
    seen.add(callId);
    changed = true;
    notice.attempts = (notice.attempts ?? 0) + 1;
    notice.lastAttemptAt = Date.now();
    try {
      send(root, root.coordinator.row, senderId, {
        purpose: 'module-result', callId, instanceId: call.instanceId, result: call.result,
      });
      notice.state = 'sent';
      delete notice.lastError;
    } catch (error) {
      notice.lastError = (typeof error === 'string' ? error : typeof error?.message === 'string'
        ? error.message : 'Host notification failed').slice(0, 500);
    }
  }
  return changed;
}

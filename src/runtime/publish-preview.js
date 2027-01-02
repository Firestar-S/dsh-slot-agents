import { realpath, stat } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { ROLE } from '../core/roles.js';
import { workAssignments } from './assignments.js';
import { callHeld } from './task-control.js';
import { artifactPath } from './delivery-view.js';
import { executionDirectory } from './workspace-scope.js';

const localPath = (base, value) => {
  if (typeof value !== 'string' || !value.trim() || /[\x00-\x1f<>]|^[/\\]{2}/u.test(value)) return null;
  const path = relative(base, resolve(base, value));
  if (!path || isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`) || path.includes(':') || path.length > 400) return null;
  return path.split(sep).join('/');
};
const field = (value, key, max) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`publish_preview ${key} requires 1–${max} characters`);
  return value.trim();
};
function declared(root, call, base, path) {
  const owns = result => result?.artifacts?.some(item => localPath(base, artifactPath(item)) === path);
  return workAssignments(call).some(a => ['accepted', 'awaiting-work'].includes(a.status) && owns(root.ledger.getTask(a.taskId)?.result)) ||
    root.record.moduleCalls.some(child => child.parentCallId === call.id && child.status === 'succeeded' && child.acceptance !== 'rejected' && owns(child.result));
}

/** Inform the root without opening a request, accepting work or ending this turn.
 * Persist the receipt first: never replay a possibly relayed preview on retry. */
export async function publishPreview(runtime, root, member, args) {
  const call = root.registry.callRecord(member.assignment?.callId);
  if (member.role !== ROLE.Supervisor || member.assignment?.purpose !== 'call' || member.instanceId !== call.instanceId ||
      call.ownerId !== root.id || call.parentCallId || call.status !== 'running' || call.pendingReport ||
      root.record.paused || root.record.userPaused || callHeld(root, call)) throw new Error('publish_preview requires a running root-owned Supervisor call');
  const base = executionDirectory(root);
  const path = localPath(base, args.path);
  if (!path || !declared(root, call, base, path)) throw new Error('Preview must name a workspace file declared in this call’s work or direct child artifacts');
  const version = field(args.version, 'version', 60);
  if (call.previews?.some(p => p.path === path && p.version === version)) return { callId: call.id, duplicate: true, path, version };
  if (call.previews?.length >= 16) throw new Error('Preview limit reached; include remaining artifacts in submit_report');
  const file = await realpath(resolve(base, path)).catch(() => null);
  if (!file || !localPath(await realpath(base), file) || !(await stat(file)).isFile()) throw new Error('Preview file unavailable inside workspace');
  const preview = { path, version, summary: field(args.summary, 'summary', 300),
    verificationGap: field(args.verificationGap, 'verificationGap', 300), at: Date.now() };
  (call.previews ??= []).push(preview);
  await runtime.save(root);
  runtime.send(root, root.coordinator.row, member.id, { purpose: 'module-preview', callId: call.id, instanceId: call.instanceId,
    preview, localFile: file.split(sep).join('/'), note: 'Interim preview only. Relay the file and verification gaps; no acceptance, reply or new authorization implied.' });
  return { callId: call.id, path, version, recorded: true, continueTurn: true };
}

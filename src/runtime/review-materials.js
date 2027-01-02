import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { executionDirectory } from './workspace-scope.js';

// Only typed evidence slots confer a review reference. Do not follow paths
// mentioned in prose, feedback, arbitrary outputs or a clarification reply.
function* references(result, report = false) {
  for (const field of ['artifacts', 'evidence']) {
    if (!Array.isArray(result?.[field])) continue;
    for (const entry of result[field]) {
      if (typeof entry === 'string') {
        // Preserve legacy report declarations. Work evidence often consists of
        // free-form statements, so require a structured path there.
        if (report || field === 'artifacts') yield { path: entry };
      } else {
        for (const key of ['path', 'file', 'uri']) {
          if (typeof entry?.[key] === 'string') yield { path: entry[key], version: entry.version };
        }
      }
    }
  }
}

/** Snapshot references at post-review dispatch. No directory scan or transcript. */
export function reviewMaterials(root, call, report) {
  const items = [], seen = new Set();
  let truncated = false;
  function add(source, id, { path, version, verificationGap }) {
    if (typeof path !== 'string' || !path.trim()) return;
    if (path.length > 512 || items.length >= 32) { truncated = true; return; }
    const item = { source, id, path };
    if (typeof version === 'string' || Number.isSafeInteger(version)) item.version = String(version).slice(0, 64);
    if (typeof verificationGap === 'string') item.verificationGap = verificationGap.slice(0, 160);
    const key = JSON.stringify(item);
    if (!seen.has(key)) { seen.add(key); items.push(item); }
  }
  for (const preview of (call.previews ?? []).slice(-4)) add('preview', call.id, preview);
  if (call.previews?.length > 4) truncated = true;
  for (const work of call.assignments ?? []) {
    if (work.operation !== 'work' || work.status !== 'accepted') continue;
    let result;
    try { result = root.ledger.getTask(work.taskId)?.result; } catch { /* archived */ }
    if (!result) { truncated = true; continue; }
    for (const entry of references(result)) add('work', work.taskId, entry);
  }
  for (const child of root.record.moduleCalls) {
    if (child.parentCallId !== call.id || child.status !== 'succeeded' || child.acceptance !== 'accepted') continue;
    for (const entry of references(child.result)) add('child', child.id, entry);
  }
  for (const entry of references(report, true)) add('report', call.id, entry);
  return { items, truncated, untrusted: true, access: 'text-only' };
}

function reviewPaths(root, member) {
  const a = member.assignment;
  const matches = d => d.sessionId === member.id && d.assignment?.purpose === 'review' &&
    d.assignment.operation === 'report' && d.callId === a.callId && d.assignment.taskId === a.taskId &&
    d.assignment.revision === a.revision && d.assignment.hash === a.hash;
  const deliveries = root.record.deliveries;
  let delivery = deliveries.find(d => d.id === member.deliveryId && matches(d));
  // A clarification resumes the original signed review, not a new grant.
  if (delivery?.kind === 'response') delivery = deliveries.findLast(d => matches(d) && d.kind === 'call');
  const inputs = delivery?.payload?.inputs;
  if (!inputs || inputs.stage !== 'post') throw new Error('No matching post-review delivery');
  return [...references(inputs.definition.context, true), ...(inputs.reviewMaterials?.items ?? [])].map(item => item.path);
}

export async function inspectReviewArtifact(root, member, { path, maxBytes = 8192, offset = 0 }) {
  const a = member.assignment;
  if (a?.purpose !== 'review' || a.operation !== 'report' || root.registry.callRecord(a.callId).pendingReport?.taskId !== a.taskId) {
    throw new Error('Artifact spot checks are limited to a pending final report review');
  }
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) throw new Error('Artifact path required');
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16384 || !Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid artifact byte range');
  const base = resolve(executionDirectory(root)), requested = resolve(base, path), name = relative(base, requested);
  const parts = name.split(sep);
  if (!name || isAbsolute(name) || parts.includes('..') || name.includes(':')) throw new Error('Artifact path escapes the workspace');
  if (/^library\/task-record(?:\/|$)/i.test(parts.join('/')) || parts.some(part => /[. ]$|[\x00-\x1f]/.test(part))) {
    throw new Error('Internal records and ambiguous paths are not review artifacts');
  }
  if (!reviewPaths(root, member).some(value => resolve(base, value) === requested)) throw new Error('Path is not declared in this review artifacts or evidence');
  try {
    const directory = await realpath(base);
    let target = directory;
    for (const part of name.split(sep)) {
      target = resolve(target, part);
      if ((await lstat(target)).isSymbolicLink()) throw new Error('Links are not review materials');
    }
    const before = await lstat(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error('Not a regular artifact');
    const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const current = await file.stat({ bigint: true });
      if (before.dev !== current.dev || before.ino !== current.ino || current.nlink !== 1n || relative(target, await realpath(target))) throw new Error('Artifact path changed');
      const bytes = Number(current.size);
      const data = Buffer.alloc(Math.min(maxBytes, Math.max(0, bytes - offset)));
      const { bytesRead } = await file.read(data, 0, data.length, offset);
      const chunk = data.subarray(0, bytesRead);
      const info = { path: name, bytes, offset, bytesRead, truncated: offset > 0 || bytesRead < bytes, untrusted: true };
      if (chunk.includes(0) || /\.(png|jpe?g|gif|webp|mp[34]|webm|mov|wav|ogg|pdf)$/i.test(name)) return { ...info, unavailable: 'binary-or-media', verified: false };
      try { return { ...info, text: new TextDecoder('utf-8', { fatal: true }).decode(chunk, { stream: offset + bytesRead < bytes }) }; }
      catch { return { ...info, unavailable: 'non-utf8-or-split-character', verified: false }; }
    } finally { await file.close(); }
  } catch { throw new Error('Artifact not found under the workspace or unsafe to read; request matching evidence'); }
}

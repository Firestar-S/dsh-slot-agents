// Bounded, non-authoritative relay. Never spread arbitrary artifacts or evidence
// into a task card, handoff or Coordinator context.
const text = (value, limit = 300) => {
  if (typeof value !== 'string') return '';
  const line = value.trim().replace(/\s+/gu, ' ');
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
};
export const artifactPath = item => typeof item === 'string' ? item : item?.path ?? item?.file;

export function reportNotes(input) {
  const notes = {};
  for (const key of ['verificationGap', 'nextAction']) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 300) throw new TypeError(`${key} must be a string of at most 300 characters`);
    if (value.trim()) notes[key] = value.trim();
  }
  return notes;
}

export function deliveryView(call) {
  const view = {}, result = call.result;
  for (const key of ['summary', 'verificationGap', 'nextAction']) {
    const value = text(result?.[key]);
    if (value) view[key] = value;
  }
  const artifacts = new Set();
  for (const item of Array.isArray(result?.artifacts) ? result.artifacts : []) {
    const path = artifactPath(item);
    // Plain declared references, NOT live links or evidence that a file exists.
    if (typeof path === 'string' && path.trim() && path.length <= 400 && !/[\x00-\x1f<>]/u.test(path) && !/^[a-z][\w+.-]+:/iu.test(path)) artifacts.add(path);
    if (artifacts.size === 3) break;
  }
  if (artifacts.size) view.artifacts = [...artifacts];
  if (result?.artifacts?.length > artifacts.size) view.artifactsOmitted = result.artifacts.length - artifacts.size;
  const p = Array.isArray(call.previews) && call.previews.at(-1);
  if (p && typeof p.path === 'string' && p.path.length <= 400 && Number.isFinite(p.at)) {
    view.preview = { path: p.path, version: text(p.version, 60), summary: text(p.summary), verificationGap: text(p.verificationGap), at: p.at };
  }
  return view;
}

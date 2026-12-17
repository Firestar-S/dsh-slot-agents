/** Display-only labels bound to a member; never an identity or authority. */
export const DISPLAY_NAME_LIMIT = 80;

export function normalizeDisplayName(value, label = 'displayName') {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new TypeError(`${label} must be a string`);
  const normalized = value.trim();
  if (!normalized) return null;
  if (normalized.length > DISPLAY_NAME_LIMIT) throw new TypeError(`${label} exceeds ${DISPLAY_NAME_LIMIT} characters`);
  if (/[\u0000-\u001f\u007f]/.test(normalized)) throw new TypeError(`${label} must not contain control characters`);
  return normalized;
}

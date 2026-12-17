import { createHash, createHmac } from 'node:crypto';

/**
 * Deterministic JSON canonicalization.
 *
 * Slot versions are signed over exactly these bytes, so the encoding must be
 * stable across processes and reject anything JSON.stringify would silently
 * drop or coerce (accessors, symbols, sparse arrays, cycles, non-finite numbers).
 */
export function canonical(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw new Error('Invalid JSON value or cycle');
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) throw new Error('Nonplain JSON object');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.some((key) => typeof key !== 'string')) throw new Error('JSON symbol key');
  for (const key of keys) {
    const descriptor = descriptors[key];
    if (!Object.hasOwn(descriptor, 'value') || (!descriptor.enumerable && !(array && key === 'length'))) {
      throw new Error('JSON accessor/nonenumerable property');
    }
  }
  ancestors.add(value);
  try {
    if (array) {
      const length = descriptors.length.value;
      if (keys.length !== length + 1) throw new Error('Sparse or decorated JSON array');
      const parts = [];
      for (let i = 0; i < length; i++) {
        if (!Object.hasOwn(descriptors, String(i))) throw new Error('Sparse JSON array');
        parts.push(canonical(descriptors[i].value, ancestors));
      }
      return '[' + parts.join(',') + ']';
    }
    return '{' + keys.sort().map((key) => JSON.stringify(key) + ':' + canonical(descriptors[key].value, ancestors)).join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

export const clone = (value) => JSON.parse(canonical(value));

export const sha256 = (value) => createHash('sha256').update(canonical(value)).digest('hex');

export const hmac = (key, value) => createHmac('sha256', key).update(canonical(value)).digest('hex');

/** Constant-time-ish comparison for hex digests of equal length. */
export function sameDigest(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

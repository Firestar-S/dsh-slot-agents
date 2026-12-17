/** Tiny shared guards for data-only protocol code. */
export const own = (value, key) => Object.hasOwn(value, key);
export const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const assert = (condition, message) => { if (!condition) throw new Error(message); };
export const ownText = (value, label) => { assert(typeof value === 'string' && value.trim(), `${label} must be nonempty`); return value; };

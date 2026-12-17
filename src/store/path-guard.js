/** One package-relative path contract shared by stores and tool loaders. */
export const SAFE_RELATIVE_PATH = value => typeof value === 'string' && value.length > 0 &&
  !value.includes('\\') && !value.startsWith('/') && !/[:\u0000-\u001f\u007f]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..');
export const assertSafeRelativePath = (value, label = 'path') => {
  if (!SAFE_RELATIVE_PATH(value)) throw new TypeError(`Invalid package-relative ${label} '${String(value)}'`);
  return value;
};

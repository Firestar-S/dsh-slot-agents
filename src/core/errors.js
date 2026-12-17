/** Stable error codes and HTTP mapping for dashboard/API boundaries. */
export const ERROR_STATUS = Object.freeze({
  INVALID_INPUT: 400,
  UNAUTHORIZED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE: 409,
  PACKAGE_NOT_FOUND: 404,
  PACKAGE_LEGACY_UNSUPPORTED: 409,
  PACKAGE_INVALID: 500,
  INTEGRITY: 500,
  INTERNAL: 500,
});

export class AppError extends Error {
  constructor(message, { code = 'INTERNAL', status, cause } = {}) {
    super(message, { cause });
    this.name = this.constructor.name;
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export const invalidInput = message => new AppError(message, { code: 'INVALID_INPUT' });
export const conflict = message => new AppError(message, { code: 'CONFLICT', status: 409 });
export const unauthorized = message => new AppError(message, { code: 'UNAUTHORIZED', status: 403 });
export const notFound = message => new AppError(message, { code: 'NOT_FOUND', status: 404 });

/** Explicit status wins; known codes map; unknown failures are bad requests. */
export function httpStatus(error) {
  if (Number.isSafeInteger(error?.status) && error.status >= 400 && error.status <= 599) return error.status;
  return ERROR_STATUS[error?.code] ?? 400;
}

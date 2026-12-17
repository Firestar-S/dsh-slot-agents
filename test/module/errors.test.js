import test from 'node:test';
import assert from 'node:assert/strict';
import { AppError, ERROR_STATUS, httpStatus, invalidInput, conflict, unauthorized, notFound } from '../../src/core/errors.js';

test('error codes map to explicit HTTP statuses without widening unknown failures', () => {
  assert.equal(httpStatus({ status: 413 }), 413);
  assert.equal(httpStatus({ code: 'PACKAGE_NOT_FOUND' }), 404);
  assert.equal(httpStatus({ code: 'PACKAGE_LEGACY_UNSUPPORTED' }), 409);
  assert.equal(httpStatus({ code: 'PACKAGE_INVALID' }), 500);
  assert.equal(httpStatus({ code: 'CONFLICT' }), 409);
  assert.equal(httpStatus({ code: 'UNKNOWN' }), 400);
  assert.equal(httpStatus(new TypeError('bad')), 400);
  assert.equal(httpStatus(null), 400);
});

test('AppError helpers carry stable codes and statuses', () => {
  for (const [error, code, status] of [
    [invalidInput('x'), 'INVALID_INPUT', 400],
    [conflict('x'), 'CONFLICT', 409],
    [unauthorized('x'), 'UNAUTHORIZED', 403],
    [notFound('x'), 'NOT_FOUND', 404],
  ]) {
    assert.equal(error.code, code);
    assert.equal(httpStatus(error), status);
    assert.equal(error instanceof AppError, true);
  }
  assert.equal(ERROR_STATUS.INTEGRITY, 500);
});

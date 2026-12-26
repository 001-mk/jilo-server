import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryFailedError } from 'typeorm';
import { AllExceptionsFilter, isDatabaseUnavailable } from './all-exceptions.filter.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function run(exception: Error) {
  const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  const res = { headersSent: false, status: vi.fn().mockReturnThis(), json: vi.fn(), setHeader: vi.fn() };
  const req = { method: 'GET', originalUrl: '/x', requestId: 'rid' };
  const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }) };
  new AllExceptionsFilter().catch(exception, host as never);
  expect(log).toHaveBeenCalledExactlyOnceWith(`GET /x [rid] ${exception.message}`, exception.stack);
  return res;
}

describe('AllExceptionsFilter', () => {
  it('maps Postgres connection exhaustion to 503 with Retry-After', () => {
    const err = Object.assign(
      new Error('remaining connection slots are reserved for roles with the SUPERUSER attribute'),
      { code: '53300' },
    );
    const res = run(err);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '5');
  });

  it('detects pool timeouts and wrapped driver errors', () => {
    expect(isDatabaseUnavailable(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(isDatabaseUnavailable(new Error('Connection terminated due to connection timeout'))).toBe(true);
    const wrapped = new QueryFailedError(
      'SELECT 1',
      [],
      Object.assign(new Error('too many clients already'), { code: '53300' }),
    );
    expect(isDatabaseUnavailable(wrapped)).toBe(true);
    expect(isDatabaseUnavailable(new Error('boom'))).toBe(false);
  });

  it('keeps unexpected errors as a generic 500', () => {
    const res = run(new Error('boom'));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.setHeader).not.toHaveBeenCalled();
  });
});

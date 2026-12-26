import { STATUS_CODES } from 'node:http';
import { ArgumentsHost, Catch, ExceptionFilter, HttpException, HttpStatus, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { QueryFailedError } from 'typeorm';

/**
 * Uniform error body. Unexpected errors are logged with the request id and returned
 * as a generic 500 so stack traces, SQL and driver messages never reach clients.
 */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let message: string | string[] = 'Something went wrong. Please try again.';
    let error = 'Internal Server Error';

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const body = exception.getResponse();
      error = STATUS_CODES[status] ?? exception.name;
      if (status === HttpStatus.TOO_MANY_REQUESTS) {
        message = 'Too many requests. Please wait a minute and try again.';
      } else if (typeof body === 'string') {
        message = body;
      } else {
        const b = body as { message?: string | string[]; error?: string };
        message = b.message ?? exception.message;
        error = b.error ?? error;
      }
    } else if (isFlashSaleLock(exception)) {
      status = HttpStatus.CONFLICT;
      message = 'This item is in a live flash sale: its price and MRP can change after the sale ends, or after you leave the sale.';
      error = 'Conflict';
    } else if (isUniqueViolation(exception)) {
      status = HttpStatus.CONFLICT;
      message = 'This record already exists';
      error = 'Conflict';
    } else if (isDatabaseUnavailable(exception)) {
      // Transient: the database is out of connection slots or the pool timed out. Tell clients to retry.
      status = HttpStatus.SERVICE_UNAVAILABLE;
      message = 'The service is busy right now. Please try again in a few seconds.';
      error = 'Service Unavailable';
      if (!res.headersSent) res.setHeader('Retry-After', '5');
    }

    if (status >= 500) {
      this.logger.error(
        `${req.method} ${req.originalUrl} [${req.requestId}] ${(exception as Error)?.message}`,
        (exception as Error)?.stack,
      );
    }

    if (!res.headersSent) {
      res.status(status).json({ statusCode: status, error, message, requestId: req.requestId });
    }
  }
}

function isUniqueViolation(err: unknown): boolean {
  if (err instanceof QueryFailedError) return (err.driverError as { code?: string })?.code === '23505';
  return (err as { code?: number })?.code === 11000;
}

/** Raised by the flash_sale_price_lock trigger (migration FlashSales). */
export function isFlashSaleLock(err: unknown): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const e = err.driverError as { code?: string; message?: string };
  return e?.code === 'P0001' && (e.message ?? '').startsWith('FLASH_SALE_LOCKED');
}

/**
 * Postgres refused the connection (too_many_connections / cannot_connect_now, incl. "remaining
 * connection slots are reserved"), the pg pool timed out waiting for a free client, or opening a
 * new connection took longer than the connect timeout.
 */
export function isDatabaseUnavailable(err: unknown): boolean {
  const e = (err instanceof QueryFailedError ? err.driverError : err) as
    { code?: string; message?: string } | undefined;
  if (!e) return false;
  if (e.code === '53300' || e.code === '57P03') return true;
  const msg = e.message ?? '';
  return /remaining connection slots are reserved|too many clients already|timeout exceeded when trying to connect|connection terminated due to connection timeout/i.test(
    msg,
  );
}

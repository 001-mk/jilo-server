import { Logger } from '@nestjs/common';
import type { RequestHandler } from 'express';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { isDatabaseUnavailable } from '../common/filters/all-exceptions.filter.js';
import { showUnavailable } from '../modules/health/server-page.js';

const logger = new Logger('DatabaseStartup');
const RETRY_SECONDS = 5;
// Only classify network failures here, where the failed connection is known to be PostgreSQL.
const networkErrors = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

// A full database must not prevent the HTTP listener from serving liveness and the outage page.
// On Vercel, keep initialization failures out of Nest's long retry loop. The middleware
// blocks API traffic until initialization succeeds, including for bad credentials.
export async function createApiDataSource(options?: DataSourceOptions) {
  if (!options) throw new Error('Missing database configuration');
  const source = new DataSource(options);
  // Vercel must be able to serve liveness before the first network connection.
  if (process.env.VERCEL === '1') return source;
  try {
    await source.initialize();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (isDatabaseUnavailable(error) || (code && networkErrors.has(code))) {
      logger.warn(`PostgreSQL unavailable at startup (${code ?? 'timeout'}). Serving 503 until connected.`);
    } else {
      throw error;
    }
  }
  return source;
}

export function databaseStartup(source: DataSource, apiPrefix: string): RequestHandler {
  const livePath = '/' + apiPrefix.replace(/^\/+|\/+$/g, '') + '/health/live';
  let ready = source.isInitialized;
  let retryAt = process.env.VERCEL === '1' ? 0 : Date.now() + RETRY_SECONDS * 1000;
  let pending: Promise<void> | undefined;

  // TypeORM sets isInitialized before building entity metadata. Wait for the whole promise.
  async function reconnect() {
    try {
      await source.initialize();
      ready = true;
      logger.log('PostgreSQL connected. Resuming API requests.');
    } catch (error) {
      retryAt = Date.now() + RETRY_SECONDS * 1000;
      const code = (error as NodeJS.ErrnoException)?.code;
      logger.error(`PostgreSQL initialization failed (${code ?? 'unknown'}). Serving 503.`);
    }
  }

  return async (req, res, next) => {
    if (ready || req.path === livePath) return next();
    if (Date.now() >= retryAt) {
      pending ??= reconnect().finally(() => {
        pending = undefined;
      });
      await pending;
      if (ready) return next();
    }
    if (req.path === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
      return showUnavailable(res);
    }
    res.set('Cache-Control', 'no-store');
    res.set('Retry-After', String(RETRY_SECONDS));
    res.status(503).json({
      statusCode: 503,
      error: 'Service Unavailable',
      message: 'The service is busy right now. Please try again in a few seconds.',
      requestId: req.requestId,
    });
  };
}

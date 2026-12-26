import { Logger } from '@nestjs/common';
import type { RequestHandler } from 'express';
import { DataSource, type DataSourceOptions } from 'typeorm';
import { isDatabaseUnavailable } from '../common/filters/all-exceptions.filter.js';
import { showUnavailable } from '../modules/health/server-page.js';

const logger = new Logger('DatabaseStartup');
const RETRY_SECONDS = 5;

// A full database must not prevent the HTTP listener from serving liveness and the outage page.
// Keep ordinary configuration, schema and authentication failures visible to Nest.
export async function createApiDataSource(options?: DataSourceOptions) {
  if (!options) throw new Error('Missing database configuration');
  const source = new DataSource(options);
  try {
    await source.initialize();
  } catch (error) {
    if (!isDatabaseUnavailable(error)) throw error;
    logger.warn('PostgreSQL unavailable at startup. Serving 503 until a connection is available.');
  }
  return source;
}

export function databaseStartup(source: DataSource, apiPrefix: string): RequestHandler {
  const livePath = '/' + apiPrefix.replace(/^\/+|\/+$/g, '') + '/health/live';
  let ready = source.isInitialized;
  let retryAt = Date.now() + RETRY_SECONDS * 1000;
  let pending: Promise<void> | undefined;

  // TypeORM sets isInitialized before building entity metadata. Wait for the whole promise.
  async function reconnect() {
    try {
      await source.initialize();
      ready = true;
      logger.log('PostgreSQL connected. Resuming API requests.');
    } catch {
      retryAt = Date.now() + RETRY_SECONDS * 1000;
      logger.warn('PostgreSQL reconnect failed. Continuing to serve 503.');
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

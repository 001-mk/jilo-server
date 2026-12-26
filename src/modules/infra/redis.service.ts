import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Redis } from 'ioredis';
import type { AppConfig } from '../../config/configuration.js';

/**
 * Optional Redis connection (REDIS_URL). When absent the app still runs on a single
 * instance with in-memory rate limits and cache; set it as soon as you run more than one.
 */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  readonly client: Redis | null;

  constructor(config: ConfigService<AppConfig, true>) {
    const url = config.get('redisUrl', { infer: true });
    this.client = url
      ? new Redis(url, {
          maxRetriesPerRequest: 2,
          enableOfflineQueue: false,
          connectTimeout: 5000,
          lazyConnect: false,
        })
      : null;
    this.client?.on('error', (err: Error) => this.logger.error(`Redis error: ${err.message}`));
    if (!this.client) {
      const level = config.get('isProduction', { infer: true }) ? 'warn' : 'log';
      this.logger[level]('REDIS_URL not set: rate limits and cache are per-instance (in memory)');
    }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.client?.quit().catch(() => undefined);
  }
}

import { Injectable, Logger } from '@nestjs/common';
import { LRUCache } from 'lru-cache';
import { RedisService } from './redis.service.js';

const MEMORY_MAX_ENTRIES = 5_000;
const KEY_PREFIX = 'mogo:cache:';

/**
 * Small read-through cache for hot, public, non-personal data (category tree, banners,
 * courier serviceability, third-party API tokens). Redis when configured, else in-process.
 * Never cache per-user data here.
 */
@Injectable()
export class CacheService {
  private readonly logger = new Logger(CacheService.name);
  private readonly memory = new LRUCache<string, { value: unknown }>({ max: MEMORY_MAX_ENTRIES });
  private readonly pending = new LRUCache<string, Promise<unknown>>({ max: MEMORY_MAX_ENTRIES });

  constructor(private readonly redis: RedisService) {}

  async get<T>(key: string): Promise<T | undefined> {
    const client = this.redis.client;
    if (client) {
      try {
        const raw = await client.get(KEY_PREFIX + key);
        return raw === null ? undefined : (JSON.parse(raw) as T);
      } catch (err) {
        this.logger.warn(`Cache read failed for ${key}: ${(err as Error).message}`);
        return undefined;
      }
    }
    return this.memory.get(key)?.value as T | undefined;
  }

  set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    this.pending.delete(key);
    return this.write(key, value, ttlSeconds);
  }

  private async write(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) return this.del(key);
    const client = this.redis.client;
    if (client) {
      await client
        .set(KEY_PREFIX + key, JSON.stringify(value), 'EX', ttlSeconds)
        .catch((err: Error) => this.logger.warn(`Cache write failed for ${key}: ${err.message}`));
      return;
    }
    this.memory.set(key, { value }, { ttl: ttlSeconds * 1000 });
  }

  async del(...keys: string[]): Promise<void> {
    if (!keys.length) return;
    for (const key of keys) this.pending.delete(key);
    const client = this.redis.client;
    if (client) {
      await client.del(...keys.map((k) => KEY_PREFIX + k)).catch(() => undefined);
      return;
    }
    keys.forEach((k) => this.memory.delete(k));
  }

  /** Share one lookup and computation per key within this process, including Redis reads. */
  wrap<T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key);
    if (existing) return existing as Promise<T>;

    const load: Promise<T> = this.get<T>(key)
      .then(async (hit) => {
        if (hit !== undefined) return hit;
        const value = await compute();
        // An invalidation during the load must not repopulate a stale category tree or token.
        if (this.pending.peek(key) === load) await this.write(key, value, ttlSeconds);
        return value;
      })
      .finally(() => {
        if (this.pending.peek(key) === load) this.pending.delete(key);
      });
    this.pending.set(key, load);
    return load;
  }
}

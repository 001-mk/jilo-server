import { Injectable, Logger } from '@nestjs/common';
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
  private readonly memory = new Map<string, { value: unknown; expiresAt: number }>();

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
    const entry = this.memory.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt < Date.now()) {
      this.memory.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    const client = this.redis.client;
    if (client) {
      await client
        .set(KEY_PREFIX + key, JSON.stringify(value), 'EX', ttlSeconds)
        .catch((err: Error) => this.logger.warn(`Cache write failed for ${key}: ${err.message}`));
      return;
    }
    if (this.memory.size >= MEMORY_MAX_ENTRIES) {
      // Map keeps insertion order: drop the oldest entry.
      const oldest = this.memory.keys().next().value;
      if (oldest !== undefined) this.memory.delete(oldest);
    }
    this.memory.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async del(...keys: string[]): Promise<void> {
    const client = this.redis.client;
    if (client) {
      await client.del(...keys.map((k) => KEY_PREFIX + k)).catch(() => undefined);
      return;
    }
    keys.forEach((k) => this.memory.delete(k));
  }

  /** Returns the cached value or computes, stores and returns it. */
  async wrap<T>(key: string, ttlSeconds: number, compute: () => Promise<T>): Promise<T> {
    const hit = await this.get<T>(key);
    if (hit !== undefined) return hit;
    const value = await compute();
    await this.set(key, value, ttlSeconds);
    return value;
  }
}

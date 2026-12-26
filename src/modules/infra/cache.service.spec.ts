import { describe, expect, it, vi } from 'vitest';
import { CacheService } from './cache.service.js';
import type { RedisService } from './redis.service.js';

const cacheWith = (client: unknown = null) => new CacheService({ client } as RedisService);

describe('CacheService', () => {
  it('shares concurrent lookups and preserves cached null and false values', async () => {
    const cache = cacheWith();
    const compute = vi.fn().mockResolvedValue(null);
    await Promise.all(Array.from({ length: 20 }, () => cache.wrap('result', 10, compute)));
    expect(await cache.wrap('result', 10, compute)).toBeNull();
    expect(compute).toHaveBeenCalledTimes(1);
    await cache.set('other', false, 60);
    expect(await cache.get('other')).toBe(false);
  });

  it('does not hold onto failed requests', async () => {
    const cache = cacheWith();
    const compute = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue('retry');
    await expect(cache.wrap('query', 10, compute)).rejects.toThrow('offline');
    expect(await cache.wrap('query', 10, compute)).toBe('retry');
  });

  it('prevents a delayed load from replacing a newer value after invalidation', async () => {
    const cache = cacheWith();
    let finish!: (value: string) => void;
    const old = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const first = cache.wrap('tree', 10, () => old);
    await cache.del('tree');
    expect(await cache.wrap('tree', 10, async () => 'new')).toBe('new');
    finish('old');
    expect(await first).toBe('old');
    expect(await cache.get('tree')).toBe('new');
  });

  it('keeps explicit updates made while loading an older value', async () => {
    const cache = cacheWith();
    const first = cache.wrap('banner', 10, async () => 'old');
    await cache.set('banner', 'updated', 60);
    await first;
    expect(await cache.get('banner')).toBe('updated');
  });

  it('evicts the least recently used value and honors a zero TTL', async () => {
    const cache = cacheWith();
    for (let i = 0; i < 5000; i++) await cache.set(String(i), i, 60);
    await cache.get('0');
    await cache.set('next', true, 60);
    expect(await cache.get('1')).toBeUndefined();
    expect(await cache.get('0')).toBe(0);
    await cache.set('0', 42, 0);
    expect(await cache.get('0')).toBeUndefined();
  });

  it('shares Redis misses and uses the requested expiry in seconds', async () => {
    const redis = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
    };
    const cache = cacheWith(redis);
    const compute = vi.fn().mockResolvedValue({ value: 1 });
    await Promise.all([cache.wrap('test', 15, compute), cache.wrap('test', 15, compute)]);
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledExactlyOnceWith('mogo:cache:test', '{"value":1}', 'EX', 15);
    expect(compute).toHaveBeenCalledTimes(1);
  });
});

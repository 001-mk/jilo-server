import { ServiceUnavailableException } from '@nestjs/common';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthController } from './health.module.js';

describe('HealthController', () => {
  const query = vi.fn();
  const controller = new HealthController({ query } as unknown as DataSource);

  beforeEach(() => {
    vi.useFakeTimers();
    query.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports liveness without querying Postgres', () => {
    expect(controller.live()).toEqual({ status: 'ok' });
    expect(query).not.toHaveBeenCalled();
  });

  it('clears the deadline as soon as Postgres responds', async () => {
    query.mockResolvedValueOnce([{ ready: true }]);
    await expect(controller.ready()).resolves.toEqual({ status: 'ok', postgres: 'up' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports unavailable until the store tables exist', async () => {
    query.mockResolvedValueOnce([{ ready: false }]).mockResolvedValueOnce([{ ready: true }]);
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(controller.ready()).resolves.toEqual({ status: 'ok', postgres: 'up' });
  });

  it('clears the deadline on a database error', async () => {
    query.mockRejectedValueOnce(new Error('offline'));
    await expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reports unavailable after two seconds without a response', async () => {
    query.mockReturnValueOnce(new Promise(() => {}));
    const result = expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await vi.advanceTimersByTimeAsync(2000);
    await result;
  });
});

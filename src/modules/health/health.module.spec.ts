import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HealthController } from './health.module.js';

describe('HealthController', () => {
  const query = vi.fn();
  const dataSource = { query } as unknown as DataSource;
  const controller = new HealthController(dataSource, new ConfigService<AppConfig, true>({ env: 'test' }));

  beforeEach(() => {
    vi.useFakeTimers();
    query.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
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

  it('allows a cold DNS fallback connection extra time only in local development', async () => {
    vi.stubEnv('VERCEL', undefined);
    const config = new ConfigService<AppConfig, true>({ env: 'development', neonDnsFallback: true });
    const local = new HealthController(dataSource, config);
    query.mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([{ ready: true }]), 3000)));
    const result = expect(local.ready()).resolves.toEqual({ status: 'ok', postgres: 'up' });
    await vi.advanceTimersByTimeAsync(3000);
    await result;
    vi.stubEnv('VERCEL', '1');
    const deployed = new HealthController(dataSource, config);
    const failure = expect(deployed.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await vi.advanceTimersByTimeAsync(2000);
    await failure;
  });

  it('reports unavailable after two seconds without a response', async () => {
    query.mockReturnValueOnce(new Promise(() => {}));
    const result = expect(controller.ready()).rejects.toBeInstanceOf(ServiceUnavailableException);
    await vi.advanceTimersByTimeAsync(2000);
    await result;
  });
});

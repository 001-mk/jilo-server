import { Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApiDataSource, databaseStartup } from './startup.js';

beforeEach(() => {
  vi.stubEnv('VERCEL', undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('database startup', () => {
  it('defers initialization on capacity errors but propagates authentication errors', async () => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const authError = Object.assign(new Error('authentication failed'), { code: '28P01' });
    vi.spyOn(DataSource.prototype, 'initialize')
      .mockRejectedValueOnce(Object.assign(new Error('full'), { code: '53300' }))
      .mockRejectedValueOnce(authError);
    const source = await createApiDataSource({ type: 'postgres' });
    expect(source.isInitialized).toBe(false);
    await expect(createApiDataSource({ type: 'postgres' })).rejects.toBe(authError);
  });

  it('serves the fallback on Vercel and logs the SQLSTATE without credential details', async () => {
    vi.stubEnv('VERCEL', '1');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const error = Object.assign(new Error('private connection details'), { code: '28P01' });
    const initialize = vi.spyOn(DataSource.prototype, 'initialize').mockRejectedValueOnce(error);
    const source = await createApiDataSource({ type: 'postgres' });
    expect(source.isInitialized).toBe(false);
    const middleware = databaseStartup(source, 'api/v1');
    const next = vi.fn();
    const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
    const visit = (path: string) => middleware({ path, method: 'GET' } as Request, res as unknown as Response, next);
    await visit('/api/v1/health/live');
    expect(next).toHaveBeenCalledTimes(1);
    expect(initialize).not.toHaveBeenCalled();
    await visit('/api/v1/health/ready');
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('28P01'));
    expect(log).not.toHaveBeenCalledWith(expect.stringContaining('private connection details'));
  });

  it.each(['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN'])('keeps the outage UI available on %s', async (code) => {
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(DataSource.prototype, 'initialize').mockRejectedValueOnce(Object.assign(new Error('offline'), { code }));
    const source = await createApiDataSource({ type: 'postgres' });
    expect(source.isInitialized).toBe(false);
  });

  it('keeps liveness available, backs off, and shares a single retry across requests', async () => {
    vi.useFakeTimers();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    vi.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const initialize = vi.fn().mockRejectedValueOnce(new Error('full')).mockResolvedValue(undefined);
    const middleware = databaseStartup({ isInitialized: false, initialize } as unknown as DataSource, 'custom');
    const next = vi.fn();
    const res = {
      set: vi.fn(),
      status: vi.fn().mockReturnThis(),
      type: vi.fn().mockReturnThis(),
      send: vi.fn(),
      json: vi.fn(),
    };
    const visit = (path: string) => middleware({ path, method: 'GET' } as Request, res as unknown as Response, next);
    await visit('/custom/health/live');
    expect(next).toHaveBeenCalledTimes(1);
    await visit('/');
    expect(res.send).toHaveBeenCalledWith(expect.stringContaining('Try again'));
    await visit('/custom/health/ready');
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503 }));
    expect(initialize).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5000);
    await visit('/');
    await visit('/custom/products');
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(5000);
    await Promise.all([visit('/'), visit('/custom/products'), visit('/custom/health/ready')]);
    expect(initialize).toHaveBeenCalledTimes(2);
    expect(next).toHaveBeenCalledTimes(4);
  });
});

import type { NestExpressApplication } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { serverPage } from '../src/modules/health/server-page.js';
import { databaseStartup } from '../src/database/startup.js';

describe('server health over HTTP', () => {
  const query = vi.fn();
  let app: NestExpressApplication;

  beforeAll(async () => {
    // Use the compiled controller so Nest receives the same constructor metadata as production.
    const url = pathToFileURL(resolve('dist/modules/health/health.module.js')).href;
    const { HealthController } = (await import(
      /* @vite-ignore */ url
    )) as typeof import('../src/modules/health/health.module.js');
    const module = await Test.createTestingModule({
      controllers: [HealthController],
      providers: [
        { provide: DataSource, useValue: { isInitialized: true, query } },
        {
          provide: ConfigService,
          useValue: new ConfigService({ env: 'test' }),
        },
      ],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>({
      logger: false,
    });
    const health = app.get(HealthController);
    app.use(databaseStartup(app.get(DataSource), 'custom'));
    app
      .getHttpAdapter()
      .getInstance()
      .get(
        '/',
        serverPage(() => health.ready(), 'custom'),
      );
    app.setGlobalPrefix('custom');
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it('serves liveness independently of the database', async () => {
    query.mockClear();
    await request(app.getHttpServer()).get('/custom/health/live').expect(200, { status: 'ok' });
    expect(query).not.toHaveBeenCalled();
  });

  it('serves the dashboard, explicit JSON and HEAD without redirecting', async () => {
    query.mockResolvedValue([{ ready: true }]);
    const http = request(app.getHttpServer());
    const page = await http.get('/').expect(200).expect('Content-Type', /html/).expect('Cache-Control', 'no-store');
    expect(page.headers.location).toBeUndefined();
    expect(page.text).toContain('/custom/health/ready');
    await http.get('/').accept('json').expect(200, { status: 'ok' });
    await http.head('/').expect(200).expect('Content-Type', /html/);
    await http.get('/custom/health/ready').expect(200, { status: 'ok', postgres: 'up' });
  });

  it('keeps outages temporary and hides database errors', async () => {
    query.mockRejectedValue(new Error('private database details'));
    const http = request(app.getHttpServer());
    const outage = await http.get('/').expect(503).expect('Retry-After', '10').expect('Cache-Control', 'no-store');
    expect(outage.text).toContain('Try again');
    expect(outage.text).not.toContain('private database details');
    await http.get('/custom/health/ready').expect(503);
    query.mockResolvedValue([{ ready: true }]);
    await http.get('/').expect(200, /Server online/);
  });
});

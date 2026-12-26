import type { AppConfig } from '../config/configuration.js';
import { typeOrmOptions } from './typeorm.config.js';

describe('typeOrmOptions', () => {
  it('passes bounded connection pool settings to pg', () => {
    const postgres = {
      url: 'postgresql://user:password@localhost:5432/mogo',
      ssl: false,
      sslRejectUnauthorized: true,
      sslCaPath: '',
      synchronize: false,
      logging: false,
      poolMax: 5,
    } satisfies AppConfig['postgres'];

    expect(typeOrmOptions(postgres).extra).toMatchObject({
      enableChannelBinding: false,
      max: 5,
      min: 0,
      connectionTimeoutMillis: 15_000,
      idleTimeoutMillis: 30_000,
      keepAlive: true,
    });
    const pooled = { ...postgres, url: postgres.url + '?sslmode=require&channel_binding=require' };
    expect(typeOrmOptions(pooled).extra).toMatchObject({ enableChannelBinding: true });
    expect(typeOrmOptions(postgres, true).extra).toMatchObject({
      max: 2,
      min: 0,
      connectionTimeoutMillis: 3_000,
      idleTimeoutMillis: 5_000,
    });
  });
});

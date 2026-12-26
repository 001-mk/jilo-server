import { Controller, Get, Module, ServiceUnavailableException } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Public } from '../../common/decorators.js';

const PING_TIMEOUT_MS = 2000;

@ApiTags('health')
@SkipThrottle()
@Controller('health')
export class HealthController {
  private pending?: Promise<{ status: string; postgres: string }>;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Liveness: the process is up. */
  @Public()
  @Get('live')
  live() {
    return { status: 'ok' };
  }

  /** Readiness: the core store tables are available within 2 s. Used by the load balancer / container orchestrator. */
  @Public()
  @Get('ready')
  ready() {
    // Share concurrent probes so an outage cannot fill the database pool with retries.
    return (this.pending ??= this.probe().finally(() => {
      this.pending = undefined;
    }));
  }

  private async probe() {
    let timeout: NodeJS.Timeout | undefined;
    try {
      const [result] = await Promise.race([
        // An empty database can accept queries before the store migrations have run.
        this.dataSource.query<{ ready: boolean }[]>(`
          SELECT to_regclass('users') IS NOT NULL
             AND to_regclass('products') IS NOT NULL
             AND to_regclass('orders') IS NOT NULL AS ready
        `),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('timeout')), PING_TIMEOUT_MS);
        }),
      ]);
      if (!result?.ready) throw new Error('Missing store tables');
      return { status: 'ok', postgres: 'up' };
    } catch {
      throw new ServiceUnavailableException({ status: 'error', postgres: 'down' });
    } finally {
      clearTimeout(timeout);
    }
  }
}

@Module({ controllers: [HealthController] })
export class HealthModule {}

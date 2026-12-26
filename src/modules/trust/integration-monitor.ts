import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

export type Provider = 'razorpay' | 'razorpayx' | 'route' | 'shiprocket' | 'email' | 'sms' | 'storage' | 'ai' | 'backup';

let sink: ((provider: Provider, operation: string, message: string, ref?: string) => void) | null = null;

/**
 * Records a failed call to an outside service (Razorpay, Shiprocket, email, R2…) so System health can
 * show what is failing and how often. Never throws: monitoring must not break the caller.
 */
export function recordIntegrationFailure(provider: Provider, operation: string, error: unknown, ref?: string): void {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  try {
    sink?.(provider, operation.slice(0, 60), message, ref?.slice(0, 120));
  } catch {
    // ignore
  }
}

@Injectable()
export class IntegrationMonitor implements OnModuleInit {
  private readonly logger = new Logger(IntegrationMonitor.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  onModuleInit(): void {
    sink = (provider, operation, message, ref) => {
      void this.dataSource
        .query(`INSERT INTO integration_failures (provider, operation, message, ref) VALUES ($1, $2, $3, $4)`, [
          provider,
          operation,
          message,
          ref ?? null,
        ])
        .catch((err: Error) => this.logger.warn(`Could not record integration failure: ${err.message}`));
    };
  }

  /** Last 24 hours by provider, plus the latest failures. */
  async summary() {
    const byProvider = (await this.dataSource.query(
      `SELECT provider, COUNT(*)::int AS failures, MAX("createdAt") AS last
         FROM integration_failures WHERE "createdAt" > now() - interval '24 hours' GROUP BY provider ORDER BY failures DESC`,
    )) as { provider: string; failures: number; last: string }[];
    const recent = await this.dataSource.query(
      `SELECT id::text, provider, operation, message, ref, "createdAt" FROM integration_failures ORDER BY "createdAt" DESC LIMIT 50`,
    );
    return { byProvider, recent };
  }

  /** Keep 90 days. */
  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'integration-failures-cleanup' })
  async cleanup(): Promise<void> {
    await this.dataSource.query(`DELETE FROM integration_failures WHERE "createdAt" < now() - interval '90 days'`);
  }
}

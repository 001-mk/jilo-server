import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { LessThan, Repository, type FindOptionsWhere } from 'typeorm';
import { AuditLog } from './audit-log.entity.js';

export interface AuditEntry {
  action: string;
  actorId?: string | null;
  actorRole?: string | null;
  entityType?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
  req?: Request;
}

const RETENTION_DAYS = 365;

@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(@InjectRepository(AuditLog) private readonly logs: Repository<AuditLog>) {}

  /** Non-blocking: audit write failures are logged, never surfaced to the caller. */
  record(entry: AuditEntry): void {
    const { req, ...rest } = entry;
    const row = this.logs.create({
      action: rest.action,
      actorId: rest.actorId ?? req?.user?.id ?? null,
      actorRole: rest.actorRole ?? req?.user?.role ?? null,
      entityType: rest.entityType ?? null,
      entityId: rest.entityId ?? null,
      metadata: rest.metadata ?? {},
      ip: req?.ip?.slice(0, 45) ?? null,
      requestId: req?.requestId?.slice(0, 64) ?? null,
    });
    void this.logs
      .save(row)
      .catch((err: Error) => this.logger.error(`Audit write failed (${entry.action}): ${err.message}`));
  }

  async list(
    page: number,
    limit: number,
    filter: { actorId?: string; action?: string; entityType?: string; entityId?: string } = {},
  ) {
    const where: FindOptionsWhere<AuditLog> = {};
    if (filter.actorId) where.actorId = filter.actorId;
    if (filter.action) where.action = filter.action;
    if (filter.entityType) where.entityType = filter.entityType;
    if (filter.entityId) where.entityId = filter.entityId;
    const [items, total] = await this.logs.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total };
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'purge-audit-logs' })
  async purgeOld(): Promise<void> {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { affected } = await this.logs.delete({ createdAt: LessThan(cutoff) });
    if (affected) this.logger.log(`Purged ${affected} audit log rows older than ${RETENTION_DAYS} days`);
  }
}

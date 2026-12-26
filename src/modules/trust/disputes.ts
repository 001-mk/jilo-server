import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Length, MaxLength, Min } from 'class-validator';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, Roles } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { LedgerEntryType } from '../finance/ledger-entry.entity.js';
import { LedgerService } from '../finance/ledger.service.js';
import { NotificationsService } from '../notifications/notifications.module.js';

export const DISPUTE_STATUSES = [
  'open',
  'under_review',
  'action_required',
  'evidence_submitted',
  'won',
  'lost',
  'closed',
] as const;

export class DisputeUpdateDto {
  @ApiPropertyOptional({ enum: DISPUTE_STATUSES })
  @IsOptional()
  @IsIn(DISPUTE_STATUSES)
  status?: (typeof DISPUTE_STATUSES)[number];
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(1000) note?: string;
}
export class DisputeRecoverDto {
  @ApiProperty() @IsUUID() vendorOrderId: string;
  @ApiProperty({ description: 'Paise to take from the seller' }) @IsInt() @Min(1) amount: number;
  @ApiProperty() @trim() @IsString() @Length(5, 300) note: string;
}

interface DisputeEvent {
  event: string;
  payload?: {
    dispute?: {
      entity?: {
        id: string;
        payment_id: string;
        amount: number;
        reason_code?: string;
        phase?: string;
        status?: string;
        respond_by?: number;
      };
    };
  };
}

/**
 * Card chargebacks (Razorpay payment disputes). Razorpay debits the marketplace when a dispute is
 * lost; finance can then recover the amount from the seller responsible with a `chargeback` ledger
 * entry (one per seller package, never more than the dispute amount in total).
 */
@Injectable()
export class DisputesService {
  private readonly logger = new Logger(DisputesService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  /** Returns true when the event was a dispute event (handled). */
  async applyWebhook(event: DisputeEvent): Promise<boolean> {
    if (!event.event.startsWith('payment.dispute.')) return false;
    const d = event.payload?.dispute?.entity;
    if (!d?.id) return true;
    const status = event.event.replace('payment.dispute.', '');
    const [payment] = (await this.dataSource.query(
      `SELECT id, "orderId" FROM payments WHERE "providerPaymentId" = $1`,
      [d.payment_id],
    )) as {
      id: string;
      orderId: string;
    }[];
    await this.dataSource.query(
      `INSERT INTO payment_disputes ("providerDisputeId", "providerPaymentId", "paymentId", "orderId", amount, "reasonCode", phase, status, "respondBy")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT ("providerDisputeId") DO UPDATE SET status = EXCLUDED.status, phase = EXCLUDED.phase, amount = EXCLUDED.amount,
         "respondBy" = COALESCE(EXCLUDED."respondBy", payment_disputes."respondBy"), "updatedAt" = now()`,
      [
        d.id,
        d.payment_id,
        payment?.id ?? null,
        payment?.orderId ?? null,
        d.amount,
        d.reason_code ?? null,
        d.phase ?? null,
        DISPUTE_STATUSES.includes(status as never) ? status : (d.status ?? 'open'),
        d.respond_by ? new Date(d.respond_by * 1000) : null,
      ],
    );
    if (!payment) this.logger.warn(`Dispute ${d.id} for unknown payment ${d.payment_id}`);
    const rupees = `₹${(d.amount / 100).toLocaleString('en-IN')}`;
    const title =
      status === 'created'
        ? `Chargeback opened: ${rupees}`
        : status === 'lost'
          ? `Chargeback lost: ${rupees}. Recover from the seller if they were at fault`
          : `Chargeback ${status.replace('_', ' ')}: ${rupees}`;
    void this.notifications.toStaff({
      type: `dispute.${status}`,
      title,
      body: d.respond_by
        ? `Respond by ${new Date(d.respond_by * 1000).toLocaleDateString('en-IN')} in the Razorpay dashboard.`
        : (d.reason_code ?? ''),
      link: '/transactions?tab=disputes',
    });
    return true;
  }

  async list(status?: string) {
    const rows = (await this.dataSource.query(
      `SELECT d.*, d.amount::bigint AS amount, d.recovered::bigint AS recovered, o."orderNumber", o."contactEmail",
              (SELECT json_agg(json_build_object('id', vo.id, 'vendorOrderNumber', vo."vendorOrderNumber", 'storeName', v."storeName", 'total', vo.total::bigint, 'vendorId', vo."vendorId",
                       'recovered', (SELECT COALESCE(-SUM(l.amount), 0)::bigint FROM vendor_ledger_entries l WHERE l.type = 'chargeback' AND l."vendorOrderId" = vo.id)))
                 FROM vendor_orders vo JOIN vendors v ON v.id = vo."vendorId" WHERE vo."orderId" = d."orderId") AS packages
         FROM payment_disputes d LEFT JOIN orders o ON o.id = d."orderId"
        ${status ? 'WHERE d.status = $1' : ''} ORDER BY (d.status IN ('open', 'action_required')) DESC, d."respondBy" NULLS LAST, d."createdAt" DESC LIMIT 200`,
      status ? [status] : [],
    )) as Record<string, unknown>[];
    return rows.map((r) => ({ ...r, amount: Number(r.amount), recovered: Number(r.recovered) }));
  }

  async update(id: string, dto: DisputeUpdateDto, actor: AuthUser) {
    const fields = Object.entries(dto).filter(([, v]) => v !== undefined);
    if (!fields.length) return { id };
    const res = (await this.dataSource.query(
      `UPDATE payment_disputes SET ${fields.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, "updatedAt" = now() WHERE id = $1 RETURNING id`,
      [id, ...fields.map(([, v]) => v)],
    )) as [unknown[], number];
    if (!res[1]) throw new NotFoundException('Dispute not found');
    this.audit.record({
      action: 'dispute.updated',
      entityType: 'payment_dispute',
      entityId: id,
      metadata: { ...dto, by: actor.id },
    });
    return { id };
  }

  /** Charges a lost chargeback (or part of it) to the seller whose package caused it. */
  async recover(id: string, dto: DisputeRecoverDto, actor: AuthUser) {
    return this.dataSource.transaction(async (manager) => {
      const [d] = (await manager.query(`SELECT * FROM payment_disputes WHERE id = $1 FOR UPDATE`, [id])) as {
        id: string;
        orderId: string | null;
        status: string;
        amount: string;
        recovered: string;
        providerDisputeId: string;
      }[];
      if (!d) throw new NotFoundException('Dispute not found');
      if (d.status !== 'lost') throw new BadRequestException('Only a lost chargeback can be recovered from a seller');
      const [vo] = (await manager.query(
        `SELECT id, "vendorId", "vendorOrderNumber", total FROM vendor_orders WHERE id = $1 AND "orderId" = $2`,
        [dto.vendorOrderId, d.orderId],
      )) as { id: string; vendorId: string; vendorOrderNumber: string; total: string }[];
      if (!vo) throw new BadRequestException('That package is not part of the disputed order');
      const left = Number(d.amount) - Number(d.recovered);
      if (dto.amount > left) throw new BadRequestException(`At most ₹${(left / 100).toFixed(2)} is left to recover`);
      if (dto.amount > Number(vo.total))
        throw new BadRequestException('More than the seller was paid for this package');
      const posted = await this.ledger.post(manager, {
        vendorId: vo.vendorId,
        type: LedgerEntryType.CHARGEBACK,
        amount: -dto.amount,
        vendorOrderId: vo.id,
        note: `Chargeback ${d.providerDisputeId} on ${vo.vendorOrderNumber}: ${dto.note}`,
        createdById: actor.id,
      });
      if (!posted) throw new BadRequestException('This package was already charged for this chargeback');
      await manager.query(`UPDATE payment_disputes SET recovered = recovered + $2, "updatedAt" = now() WHERE id = $1`, [
        id,
        dto.amount,
      ]);
      this.audit.record({
        action: 'dispute.recovered',
        entityType: 'payment_dispute',
        entityId: id,
        metadata: { ...dto, by: actor.id },
      });
      return { id, recovered: Number(d.recovered) + dto.amount };
    });
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('admin / disputes')
@Roles(...STAFF_ROLES)
@Controller('admin/disputes')
export class DisputesController {
  constructor(private readonly disputes: DisputesService) {}

  @Can('payments.view', 'finance.view')
  @Get()
  list(@Query('status') status?: string) {
    return this.disputes.list(DISPUTE_STATUSES.includes(status as never) ? status : undefined);
  }

  @Can('payments.manage')
  @Patch(':id')
  update(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: DisputeUpdateDto) {
    return this.disputes.update(id, dto, user);
  }

  @Can('adjustments.manage')
  @Post(':id/recover')
  recover(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: DisputeRecoverDto) {
    return this.disputes.recover(id, dto, user);
  }
}

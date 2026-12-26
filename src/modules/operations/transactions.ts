import { BadRequestException, Body, Controller, Get, Injectable, Post, Query } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
} from 'class-validator';
import { DataSource } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { Can, CurrentUser, Roles } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { RedisService } from '../infra/redis.service.js';
import { StorageService } from '../uploads/storage.service.js';
import { IntegrationMonitor } from '../trust/integration-monitor.js';
import { ComplianceService } from '../trust/compliance.js';
import { NotFoundException, Param } from '@nestjs/common';

export class PaymentQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['created', 'captured', 'failed', 'refunded'] })
  @IsOptional()
  @IsIn(['created', 'captured', 'failed', 'refunded'])
  status?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() to?: string;
}
export class CodQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['pending', 'remitted', 'in_transit'] })
  @IsOptional()
  @IsIn(['pending', 'remitted', 'in_transit'])
  state?: string;
}
export class CodRemitDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  vendorOrderIds: string[];
  @ApiProperty({ description: 'UTR / courier remittance reference' })
  @trim()
  @IsString()
  @Length(3, 120)
  reference: string;
}

/** Money coming in: online payments, refunds, cash-on-delivery collections and the payment webhook log. */
@Injectable()
export class TransactionsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async summary(from?: string, to?: string) {
    const range = [from ? new Date(from) : new Date(Date.now() - 30 * 86_400_000), to ? new Date(to) : new Date()];
    const [row] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'captured'), 0)::bigint AS captured,
              COUNT(*) FILTER (WHERE p.status = 'captured')::int AS "capturedCount",
              COUNT(*) FILTER (WHERE p.status = 'failed')::int AS failed,
              COUNT(*) FILTER (WHERE p.status = 'created')::int AS abandoned,
              COALESCE(SUM(p.fee) FILTER (WHERE p.status = 'captured'), 0)::bigint AS fees
         FROM payments p WHERE p."createdAt" >= $1 AND p."createdAt" < $2`,
      range,
    )) as Record<string, string>[];
    const [refunds] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(vo."refundAmount"), 0)::bigint AS refunded FROM vendor_orders vo WHERE vo."refundStatus" = 'processed' AND vo."updatedAt" >= $1 AND vo."updatedAt" < $2`,
      range,
    )) as Record<string, string>[];
    const [cod] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(vo.total - vo."cancelledAmount") FILTER (WHERE vo.status = 'delivered' AND vo."codRemittedAt" IS NULL), 0)::bigint AS "toCollect",
              COUNT(*) FILTER (WHERE vo.status = 'delivered' AND vo."codRemittedAt" IS NULL)::int AS "toCollectCount",
              COALESCE(SUM(vo.total - vo."cancelledAmount") FILTER (WHERE vo.status IN ('shipped', 'out_for_delivery')), 0)::bigint AS "inTransit",
              COALESCE(SUM(vo.total - vo."cancelledAmount") FILTER (WHERE vo."codRemittedAt" >= $1 AND vo."codRemittedAt" < $2), 0)::bigint AS remitted
         FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE o."paymentMethod" = 'cod' AND vo."replacementForReturnId" IS NULL`,
      range,
    )) as Record<string, string>[];
    return {
      from: range[0],
      to: range[1],
      online: {
        captured: Number(row?.captured ?? 0),
        capturedCount: Number(row?.capturedCount ?? 0),
        failed: Number(row?.failed ?? 0),
        abandoned: Number(row?.abandoned ?? 0),
      },
      gatewayFees: Number(row?.fees ?? 0),
      disputes: await this.dataSource
        .query(
          `SELECT COUNT(*) FILTER (WHERE status IN ('open', 'action_required', 'under_review'))::int AS open, COALESCE(SUM(amount) FILTER (WHERE status = 'lost'), 0)::bigint AS lost, COALESCE(SUM(recovered), 0)::bigint AS recovered FROM payment_disputes`,
        )
        .then((r: Record<string, string>[]) => ({
          open: Number(r[0]?.open ?? 0),
          lost: Number(r[0]?.lost ?? 0),
          recovered: Number(r[0]?.recovered ?? 0),
        })),
      refunded: Number(refunds?.refunded ?? 0),
      cod: {
        toCollect: Number(cod?.toCollect ?? 0),
        toCollectCount: Number(cod?.toCollectCount ?? 0),
        inTransit: Number(cod?.inTransit ?? 0),
        remitted: Number(cod?.remitted ?? 0),
      },
    };
  }

  async payments(q: PaymentQueryDto) {
    const where = ['1=1'];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (q.status === 'refunded')
      where.push(`EXISTS (SELECT 1 FROM vendor_orders vo WHERE vo."orderId" = o.id AND vo."refundAmount" > 0)`);
    else if (q.status) add(`p.status = ?`, q.status);
    if (q.search)
      add(
        `(o."orderNumber" ILIKE ? OR p."providerPaymentId" ILIKE ? OR p."providerOrderId" ILIKE ? OR o."contactEmail" ILIKE ?)`,
        `%${q.search}%`,
      );
    if (q.from) add(`p."createdAt" >= ?`, new Date(q.from));
    if (q.to) add(`p."createdAt" < ?`, new Date(q.to));
    const sqlWhere = where.join(' AND ');
    const [{ total }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM payments p JOIN orders o ON o.id = p."orderId" WHERE ${sqlWhere}`,
      params,
    )) as {
      total: number;
    }[];
    const rows = (await this.dataSource.query(
      `SELECT p.id, p.provider, p."providerOrderId", p."providerPaymentId", p.amount::bigint AS amount, p.status, p."failureReason", p."capturedAt", p."createdAt",
              o.id AS "orderId", o."orderNumber", o."contactEmail", o.status AS "orderStatus",
              (SELECT COALESCE(SUM(vo."refundAmount"), 0)::bigint FROM vendor_orders vo WHERE vo."orderId" = o.id) AS refunded
         FROM payments p JOIN orders o ON o.id = p."orderId" WHERE ${sqlWhere}
        ORDER BY p."createdAt" DESC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    )) as Record<string, unknown>[];
    return paginate(
      rows.map((r) => ({ ...r, amount: Number(r.amount), refunded: Number(r.refunded) })),
      total,
      q,
    );
  }

  /** Cash-on-delivery packages: delivered and waiting for the courier's remittance, or already remitted. */
  async cod(q: CodQueryDto) {
    const state =
      q.state === 'remitted'
        ? `vo."codRemittedAt" IS NOT NULL`
        : q.state === 'in_transit'
          ? `vo.status IN ('shipped', 'out_for_delivery')`
          : `vo.status = 'delivered' AND vo."codRemittedAt" IS NULL`;
    const base = `FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" JOIN vendors v ON v.id = vo."vendorId"
      LEFT JOIN shipments s ON s."vendorOrderId" = vo.id
      WHERE o."paymentMethod" = 'cod' AND vo."replacementForReturnId" IS NULL AND ${state}`;
    const [{ total }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS total ${base}`)) as { total: number }[];
    const rows = (await this.dataSource.query(
      `SELECT vo.id, vo."vendorOrderNumber", (vo.total - vo."cancelledAmount")::bigint AS total, vo.status, vo."deliveryMode", vo."codRemittedAt", vo."codRemittanceRef", vo."updatedAt",
              COALESCE(s."courierName", vo.carrier) AS carrier, COALESCE(s.awb, vo."trackingNumber") AS awb, v."storeName", o."orderNumber"
         ${base} ORDER BY vo."updatedAt" ASC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
    )) as Record<string, unknown>[];
    return paginate(
      rows.map((r) => ({ ...r, total: Number(r.total) })),
      total,
      q,
    );
  }

  async markRemitted(dto: CodRemitDto, actor: AuthUser) {
    const rows = (await this.dataSource.query(
      `UPDATE vendor_orders vo SET "codRemittedAt" = now(), "codRemittanceRef" = $2
         FROM orders o WHERE o.id = vo."orderId" AND vo.id = ANY($1) AND o."paymentMethod" = 'cod' AND vo.status = 'delivered' AND vo."codRemittedAt" IS NULL
       RETURNING vo.id, (vo.total - vo."cancelledAmount")::bigint AS total`,
      [dto.vendorOrderIds, dto.reference],
    )) as [{ id: string; total: string }[], number];
    const updated = rows[0] ?? [];
    if (!updated.length)
      throw new BadRequestException(
        'None of these packages are delivered cash-on-delivery packages awaiting remittance',
      );
    const amount = updated.reduce((s, r) => s + Number(r.total), 0);
    this.audit.record({
      action: 'cod.remitted',
      entityType: 'vendor_order',
      entityId: updated[0]!.id,
      metadata: { count: updated.length, amount, reference: dto.reference, by: actor.id },
    });
    return { updated: updated.length, amount };
  }

  webhooks(provider?: string) {
    return this.dataSource.query(
      `SELECT id, provider, "eventId", "eventType", "receivedAt" FROM webhook_events ${provider ? 'WHERE provider = $1' : ''} ORDER BY "receivedAt" DESC LIMIT 200`,
      provider ? [provider] : [],
    );
  }
}

/** Health of everything the marketplace depends on, for the super admin. */
@Injectable()
export class SystemService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly redis: RedisService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly monitor: IntegrationMonitor,
  ) {}

  private async timed<T>(fn: () => Promise<T>): Promise<{ ok: boolean; ms: number; detail?: string }> {
    const start = Date.now();
    try {
      await Promise.race([
        fn(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out after 3 s')), 3000)),
      ]);
      return { ok: true, ms: Date.now() - start };
    } catch (err) {
      return { ok: false, ms: Date.now() - start, detail: (err as Error).message.slice(0, 200) };
    }
  }

  async health() {
    const razorpay = this.config.get('razorpay', { infer: true });
    const mail = this.config.get('mail', { infer: true });
    const courier = this.config.get('courier', { infer: true });
    const [database, cache] = await Promise.all([
      this.timed(() => this.dataSource.query('SELECT 1')),
      this.redis.client
        ? this.timed(() => this.redis.client!.ping())
        : Promise.resolve({ ok: false, ms: 0, detail: 'Not configured (in-memory fallback)' }),
    ]);
    const [db] = (await this.dataSource.query(
      `SELECT pg_database_size(current_database())::bigint AS size, (SELECT COUNT(*)::int FROM pg_stat_activity WHERE datname = current_database()) AS connections,
              (SELECT MAX(timestamp)::bigint FROM typeorm_migrations) AS "lastMigration", version() AS version`,
    )) as Record<string, string>[];
    const lastWebhook = (await this.dataSource.query(
      `SELECT provider, MAX("receivedAt") AS at FROM webhook_events GROUP BY provider`,
    )) as { provider: string; at: string }[];
    const [jobs] = (await this.dataSource.query(
      `SELECT (SELECT COUNT(*)::int FROM vendor_orders WHERE status = 'pending' AND "createdAt" < now() - interval '2 days') AS "staleOrders",
              (SELECT COUNT(*)::int FROM orders WHERE "paymentStatus" = 'pending' AND "paymentDueAt" < now() - interval '1 hour') AS "unexpiredPayments",
              ((SELECT COUNT(*) FROM return_requests WHERE status = 'received' AND "refundStatus" = 'failed') + (SELECT COUNT(*) FROM item_cancellations WHERE "refundStatus" = 'failed'))::int AS "failedRefunds"`,
    )) as Record<string, number>[];
    const mem = process.memoryUsage();
    const backup = await this.backupStatus();
    return {
      checkedAt: new Date(),
      app: {
        uptimeSeconds: Math.round(process.uptime()),
        node: process.version,
        memoryMb: Math.round(mem.rss / 1048576),
        env: process.env.NODE_ENV ?? 'development',
      },
      services: [
        {
          name: 'Database (PostgreSQL)',
          ...database,
          info: db ? `${(Number(db.size) / 1048576).toFixed(0)} MB · ${db.connections} connections` : undefined,
        },
        { name: 'Cache & rate limits (Redis)', ...cache },
        {
          name: 'File storage (Cloudflare R2)',
          ok: this.storage.enabled,
          ms: 0,
          detail: this.storage.enabled ? undefined : 'Not configured: uploads are off',
        },
        {
          name: 'Payments (Razorpay)',
          ok: Boolean(razorpay.keyId && razorpay.keySecret),
          ms: 0,
          detail: razorpay.webhookSecret ? undefined : 'Webhook secret missing',
        },
        {
          name: 'Seller payouts (Razorpay Route / X)',
          ok: razorpay.routeEnabled || Boolean(razorpay.xAccountNumber),
          ms: 0,
          detail: razorpay.routeEnabled
            ? 'Route enabled'
            : razorpay.xAccountNumber
              ? 'RazorpayX payouts'
              : 'Manual payouts only',
        },
        {
          name: 'Courier (Shiprocket)',
          ok: courier.provider === 'shiprocket' && Boolean(courier.shiprocket.email),
          ms: 0,
          detail: courier.provider === 'shiprocket' ? undefined : 'Manual tracking numbers',
        },
        {
          name: 'Email (Resend)',
          ok: Boolean(mail.resendApiKey),
          ms: 0,
          detail: mail.resendApiKey ? mail.fromAddress : 'Not configured: emails are logged only',
        },
        {
          name: 'Independent backups',
          ok: backup.healthy,
          ms: 0,
          detail: backupNote(backup),
        },
      ],
      database: {
        version: db?.version?.split(' on ')[0],
        lastMigration: db?.lastMigration ? Number(db.lastMigration) : null,
      },
      webhooks: lastWebhook,
      queues: jobs,
      integrations: await this.monitor.summary(),
      backups: backupNote(backup),
      backup,
    };
  }

  /**
   * Our own backups (node dist/database/backup.js or the nightly job). Healthy when never set up (the host's
   * snapshots still apply) or when the newest successful one is under 36 hours old and the last run worked.
   */
  private async backupStatus() {
    const [r] = (await this.dataSource
      .query(
        `SELECT (SELECT row_to_json(x) FROM (SELECT status, target, key, bytes::bigint AS bytes, encrypted, error, "finishedAt" FROM backup_runs ORDER BY "finishedAt" DESC LIMIT 1) x) AS last,
                (SELECT MAX("finishedAt") FROM backup_runs WHERE status = 'ok') AS "lastOkAt"`,
      )
      .catch(() => [{ last: null, lastOkAt: null }])) as { last: { status: string; target: string; key: string | null; bytes: number | null; encrypted: boolean; error: string | null; finishedAt: string } | null; lastOkAt: string | null }[];
    const last = r?.last ?? null;
    const lastOkAt = r?.lastOkAt ? new Date(r.lastOkAt) : null;
    const stale = Boolean(last) && (!lastOkAt || Date.now() - lastOkAt.getTime() > 36 * 3_600_000);
    return { configured: Boolean(last), last, lastOkAt, healthy: !last || (!stale && last.status === 'ok') };
  }

  abandonedCarts(q: PaginationQueryDto) {
    return this.dataSource
      .query(
        `SELECT u.id AS "userId", u.email, TRIM(CONCAT(u."firstName", ' ', u."lastName")) AS name,
                COUNT(c.id)::int AS items, SUM(c.quantity)::int AS units,
                COALESCE(SUM(pv.price * c.quantity), 0)::bigint AS value, MAX(c."updatedAt") AS "lastActivity",
                (SELECT r."sentAt" FROM cart_reminders r WHERE r."userId" = u.id) AS "remindedAt",
                COUNT(*) OVER()::int AS total
           FROM cart_items c JOIN users u ON u.id = c."userId" JOIN product_variants pv ON pv.id = c."variantId"
          GROUP BY u.id HAVING MAX(c."updatedAt") < now() - interval '1 hour'
          ORDER BY MAX(c."updatedAt") DESC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      )
      .then((rows: Record<string, unknown>[]) =>
        paginate(
          rows.map(({ total: _t, ...r }) => ({ ...r, value: Number(r.value) })),
          Number(rows[0]?.total ?? 0),
          q,
        ),
      );
  }
}

@ApiTags('admin / payments')
@Roles(...STAFF_ROLES)
@Controller('admin')
export class AdminTransactionsController {
  constructor(
    private readonly tx: TransactionsService,
    private readonly system: SystemService,
    private readonly compliance: ComplianceService,
  ) {}

  @Can('payments.view', 'finance.view')
  @Get('payments/summary')
  summary(@Query('from') from?: string, @Query('to') to?: string) {
    const valid = (d?: string) => (d && !Number.isNaN(Date.parse(d)) ? d : undefined);
    return this.tx.summary(valid(from), valid(to));
  }

  @Can('payments.view', 'finance.view')
  @Get('payments')
  payments(@Query() q: PaymentQueryDto) {
    return this.tx.payments(q);
  }

  @Can('payments.view', 'finance.view')
  @Get('payments/cod')
  cod(@Query() q: CodQueryDto) {
    return this.tx.cod(q);
  }

  @Can('payments.manage')
  @Post('payments/cod/remitted')
  remitted(@CurrentUser() user: AuthUser, @Body() dto: CodRemitDto) {
    return this.tx.markRemitted(dto, user);
  }

  @Can('payments.view', 'platform.view')
  @Get('payments/webhooks')
  webhooks(@Query('provider') provider?: string) {
    return this.tx.webhooks(provider && /^[a-z]{2,20}$/.test(provider) ? provider : undefined);
  }

  /** Super admin: run a scheduled job now (after fixing whatever made it fail, or to test). */
  @Can('platform.view')
  @Post('system/jobs/:name/run')
  runJob(@Param('name') name: string) {
    if (name === 'product-expiry') return this.compliance.expiry();
    if (name === 'late-dispatch') return this.compliance.lateDispatch().then((late) => ({ late }));
    if (name === 'order-acceptance') return this.compliance.acceptanceEscalation().then((escalated) => ({ escalated }));
    throw new NotFoundException('Unknown job');
  }

  @Can('platform.view')
  @Get('system/health')
  health() {
    return this.system.health();
  }

  @Can('customers.view', 'analytics.view')
  @Get('abandoned-carts')
  abandoned(@Query() q: PaginationQueryDto) {
    return this.system.abandonedCarts(q);
  }
}

function backupNote(b: { configured: boolean; last: { status: string; target: string; bytes: number | null; encrypted: boolean; error: string | null } | null; lastOkAt: Date | null }): string {
  const host = 'The database host also keeps its own snapshots (Aiven: daily backups and point-in-time recovery).';
  if (!b.configured || !b.last) return `Independent backups are not set up yet (see MULTIVENDOR_ADMIN.md, Backups). ${host}`;
  if (b.last.status !== 'ok') return `The last backup FAILED: ${b.last.error ?? 'unknown error'}. Last good one: ${b.lastOkAt?.toISOString() ?? 'never'}.`;
  const mb = b.last.bytes ? `${(b.last.bytes / 1_048_576).toFixed(1)} MB` : '';
  return `Last good backup ${b.lastOkAt?.toISOString()} (${[mb, b.last.target, b.last.encrypted ? 'encrypted' : 'not encrypted'].filter(Boolean).join(', ')}). ${host} Test a restore at least once a quarter.`;
}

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
  Req,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Length, MaxLength, Min } from 'class-validator';
import type { Request } from 'express';
import sanitizeHtml from 'sanitize-html';
import { DataSource } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { Can, CurrentUser, CurrentVendor, Public, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { SANITIZE } from '../content/content.service.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

// ---------------- DTOs ----------------

export class PublishAgreementDto {
  @ApiProperty() @trim() @IsString() @Length(3, 120) title: string;
  @ApiProperty({ description: 'HTML (sanitised)' }) @IsString() @Length(50, 200_000) body: string;
  @ApiPropertyOptional({ description: 'What changed, shown to sellers' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(500)
  summary?: string;
}
export class AcceptAgreementDto {
  @ApiProperty() @IsInt() @Min(1) version: number;
  @ApiProperty() @IsBoolean() accept: boolean;
}
export const REPORT_REASONS = [
  'counterfeit',
  'prohibited',
  'misleading',
  'wrong_category',
  'offensive',
  'expired',
  'unsafe',
  'other',
] as const;
export class ProductReportDto {
  @ApiProperty({ enum: REPORT_REASONS }) @IsIn(REPORT_REASONS) reason: (typeof REPORT_REASONS)[number];
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(1000) details?: string;
}
export class ResolveReportDto {
  @ApiProperty({ enum: ['resolved', 'dismissed'] }) @IsIn(['resolved', 'dismissed']) status: 'resolved' | 'dismissed';
  @ApiProperty() @trim() @IsString() @Length(3, 500) resolution: string;
  @ApiPropertyOptional({ description: 'Take the listing off the shop (sent back to the seller as rejected)' })
  @IsOptional()
  @IsBoolean()
  hideProduct?: boolean;
}

const REPORT_ALERT_AT = 3;

/** Seller agreement versions & acceptance, customer product reports, price history, expiry and dispatch jobs. */
@Injectable()
export class ComplianceService {
  private readonly logger = new Logger(ComplianceService.name);
  private readonly dispatchSlaHours: number;
  private readonly acceptSlaHours: number;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.dispatchSlaHours = config.get('commerce', { infer: true }).dispatchSlaHours;
    this.acceptSlaHours = config.get('commerce', { infer: true }).orderAcceptSlaHours;
  }

  // ---------- seller agreement ----------

  async currentAgreement() {
    const [a] = (await this.dataSource.query(
      `SELECT id, version, title, body, summary, "publishedAt" FROM seller_agreements ORDER BY version DESC LIMIT 1`,
    )) as { id: string; version: number; title: string; body: string; summary: string | null; publishedAt: string }[];
    return a ?? null;
  }

  async agreementStatus(vendorId: string) {
    const current = await this.currentAgreement();
    const [accepted] = (await this.dataSource.query(
      `SELECT a.version, x."acceptedAt" FROM seller_agreement_acceptances x JOIN seller_agreements a ON a.id = x."agreementId"
        WHERE x."vendorId" = $1 ORDER BY a.version DESC LIMIT 1`,
      [vendorId],
    )) as { version: number; acceptedAt: string }[];
    return {
      current,
      acceptedVersion: accepted?.version ?? null,
      acceptedAt: accepted?.acceptedAt ?? null,
      required: Boolean(current && accepted?.version !== current.version),
    };
  }

  async ownedVendor(userId: string): Promise<{ id: string } | undefined> {
    const [v] = (await this.dataSource.query(`SELECT id FROM vendors WHERE "ownerId" = $1`, [userId])) as {
      id: string;
    }[];
    return v;
  }

  async accept(userId: string, dto: AcceptAgreementDto, req: Request) {
    if (!dto.accept) throw new BadRequestException('Tick the box to accept the agreement');
    const [v] = (await this.dataSource.query(`SELECT id FROM vendors WHERE "ownerId" = $1`, [userId])) as {
      id: string;
    }[];
    if (!v) throw new NotFoundException('Only the store owner can accept the seller agreement');
    const current = await this.currentAgreement();
    if (!current || current.version !== dto.version)
      throw new BadRequestException('The agreement changed. Please read the latest version.');
    await this.dataSource.query(
      `INSERT INTO seller_agreement_acceptances ("vendorId", "agreementId", "userId", ip, "userAgent") VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("vendorId", "agreementId") DO NOTHING`,
      [v.id, current.id, userId, req.ip ?? null, (req.get('user-agent') ?? '').slice(0, 300)],
    );
    this.audit.record({
      action: 'vendor.agreement_accepted',
      entityType: 'vendor',
      entityId: v.id,
      metadata: { version: current.version },
      req,
    });
    return this.agreementStatus(v.id);
  }

  async publishAgreement(dto: PublishAgreementDto, actor: AuthUser) {
    const [row] = (await this.dataSource.query(
      `INSERT INTO seller_agreements (version, title, body, summary, "publishedById")
       VALUES ((SELECT COALESCE(MAX(version), 0) + 1 FROM seller_agreements), $1, $2, $3, $4) RETURNING id, version`,
      [dto.title, sanitizeHtml(dto.body, SANITIZE), dto.summary ?? null, actor.id],
    )) as { id: string; version: number }[];
    const owners = (await this.dataSource.query(
      `SELECT "ownerId" FROM vendors WHERE status IN ('approved', 'pending')`,
    )) as { ownerId: string }[];
    for (const o of owners) {
      void this.notifications.toUser(o.ownerId, {
        type: 'agreement.updated',
        title: `Seller agreement updated (version ${row!.version})`,
        body: dto.summary ?? 'Please read and accept the new seller agreement.',
        link: '/dashboard',
      });
    }
    this.audit.record({
      action: 'agreement.published',
      entityType: 'seller_agreement',
      entityId: row!.id,
      metadata: { version: row!.version, by: actor.id },
    });
    return row;
  }

  agreements() {
    return this.dataSource.query(
      `SELECT a.id, a.version, a.title, a.summary, a."publishedAt",
              (SELECT COUNT(*)::int FROM seller_agreement_acceptances x WHERE x."agreementId" = a.id) AS accepted,
              (SELECT COUNT(*)::int FROM vendors WHERE status = 'approved') AS sellers
         FROM seller_agreements a ORDER BY a.version DESC`,
    );
  }

  vendorAcceptances(vendorId: string) {
    return this.dataSource.query(
      `SELECT a.version, a.title, x."acceptedAt", x.ip FROM seller_agreement_acceptances x JOIN seller_agreements a ON a.id = x."agreementId"
        WHERE x."vendorId" = $1 ORDER BY a.version DESC`,
      [vendorId],
    );
  }

  // ---------- product reports ----------

  async report(userId: string, productId: string, dto: ProductReportDto) {
    const [p] = (await this.dataSource.query(`SELECT id, name FROM products WHERE id = $1 AND status = 'active'`, [
      productId,
    ])) as { id: string; name: string }[];
    if (!p) throw new NotFoundException('Product not found');
    await this.dataSource.query(
      `INSERT INTO product_reports ("productId", "userId", reason, details) VALUES ($1, $2, $3, $4)
       ON CONFLICT ("productId", "userId") DO UPDATE SET reason = EXCLUDED.reason, details = EXCLUDED.details, status = 'open', "createdAt" = now()`,
      [productId, userId, dto.reason, dto.details ?? null],
    );
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM product_reports WHERE "productId" = $1 AND status = 'open'`,
      [productId],
    )) as {
      n: number;
    }[];
    if (n === REPORT_ALERT_AT || dto.reason === 'unsafe' || dto.reason === 'prohibited') {
      void this.notifications.toStaff({
        type: 'product.reported',
        title: `"${p.name}" reported ${n} time${n === 1 ? '' : 's'}`,
        body: `Latest reason: ${dto.reason.replace('_', ' ')}`,
        link: '/moderation?tab=reports',
      });
    }
    return { ok: true };
  }

  reports(status = 'open') {
    return this.dataSource.query(
      `SELECT r."productId", p.name AS "productName", p.slug, p.status AS "productStatus", v."storeName", v.id AS "vendorId",
              COUNT(*)::int AS reports, MAX(r."createdAt") AS "lastReport",
              json_agg(json_build_object('id', r.id, 'reason', r.reason, 'details', r.details, 'createdAt', r."createdAt") ORDER BY r."createdAt" DESC) AS items
         FROM product_reports r JOIN products p ON p.id = r."productId" JOIN vendors v ON v.id = p."vendorId"
        WHERE r.status = $1 GROUP BY r."productId", p.name, p.slug, p.status, v."storeName", v.id
        ORDER BY COUNT(*) DESC, MAX(r."createdAt") DESC LIMIT 100`,
      [status],
    );
  }

  /** Resolves every open report on a product at once, optionally taking the listing down. */
  async resolve(productId: string, dto: ResolveReportDto, actor: AuthUser) {
    const res = (await this.dataSource.query(
      `UPDATE product_reports SET status = $2, resolution = $3, "resolvedById" = $4, "resolvedAt" = now() WHERE "productId" = $1 AND status = 'open' RETURNING id`,
      [productId, dto.status, dto.resolution, actor.id],
    )) as [unknown[], number];
    if (!res[1]) throw new NotFoundException('No open reports for this product');
    if (dto.hideProduct) {
      const [rows] = (await this.dataSource.query(
        `UPDATE products p SET status = 'rejected', "rejectionReason" = $2 FROM vendors v WHERE p.id = $1 AND v.id = p."vendorId" RETURNING p.name, v."ownerId"`,
        [productId, `Taken down after customer reports: ${dto.resolution}`.slice(0, 500)],
      )) as [{ name: string; ownerId: string }[], number];
      const row = rows[0];
      if (row) {
        void this.notifications.toUser(row.ownerId, {
          type: 'product.taken_down',
          title: `"${row.name}" was taken off the shop`,
          body: dto.resolution,
          link: '/product/all_product?status=rejected',
        });
      }
    }
    this.audit.record({
      action: 'product.reports_resolved',
      entityType: 'product',
      entityId: productId,
      metadata: { ...dto, by: actor.id },
    });
    return { resolved: res[1] };
  }

  // ---------- price history ----------

  priceHistory(variantId: string, vendorId?: string) {
    return this.dataSource
      .query(
        `SELECT h.id::text, h.price::bigint AS price, h."vendorPrice"::bigint AS "vendorPrice", h."compareAtPrice"::bigint AS "compareAtPrice", h."createdAt",
              TRIM(CONCAT(u."firstName", ' ', u."lastName")) AS actor
         FROM price_history h LEFT JOIN users u ON u.id = h."actorId"
        WHERE h."variantId" = $1 AND ($2::uuid IS NULL OR h."vendorId" = $2) ORDER BY h."createdAt" DESC, h.id DESC LIMIT 100`,
        [variantId, vendorId ?? null],
      )
      .then((rows: Record<string, unknown>[]) =>
        rows.map((r) => ({
          ...r,
          price: Number(r.price),
          vendorPrice: Number(r.vendorPrice),
          compareAtPrice: r.compareAtPrice === null ? null : Number(r.compareAtPrice),
        })),
      );
  }

  // ---------- scheduled jobs ----------

  /** Daily: take expired batches off sale and warn sellers a week ahead. */
  @Cron(CronExpression.EVERY_DAY_AT_6AM, { name: 'product-expiry' })
  async expiry(): Promise<{ expired: number; expiringSoon: number }> {
    const expired = (await this.dataSource.query(
      `UPDATE product_variants pv SET "isActive" = false WHERE pv."isActive" AND pv."expiresOn" IS NOT NULL AND pv."expiresOn" < CURRENT_DATE
       RETURNING pv.id, pv.sku, pv."vendorId"`,
    )) as [{ sku: string; vendorId: string }[], number];
    const soon = (await this.dataSource.query(
      `SELECT pv.sku, pv."vendorId", pv."expiresOn" FROM product_variants pv WHERE pv."isActive" AND pv.stock > 0 AND pv."expiresOn" = CURRENT_DATE + 7`,
    )) as { sku: string; vendorId: string; expiresOn: string }[];
    const byVendor = new Map<string, { expired: string[]; soon: string[] }>();
    for (const r of expired[0] ?? [])
      (byVendor.get(r.vendorId) ?? byVendor.set(r.vendorId, { expired: [], soon: [] }).get(r.vendorId)!).expired.push(
        r.sku,
      );
    for (const r of soon)
      (byVendor.get(r.vendorId) ?? byVendor.set(r.vendorId, { expired: [], soon: [] }).get(r.vendorId)!).soon.push(
        r.sku,
      );
    for (const [vendorId, v] of byVendor) {
      const [o] = (await this.dataSource.query(`SELECT "ownerId" FROM vendors WHERE id = $1`, [vendorId])) as {
        ownerId: string;
      }[];
      if (!o) continue;
      void this.notifications.toUser(o.ownerId, {
        type: 'stock.expiry',
        title: v.expired.length
          ? `${v.expired.length} expired item(s) taken off sale`
          : `${v.soon.length} item(s) expire in 7 days`,
        body: [
          v.expired.length ? `Expired: ${v.expired.slice(0, 8).join(', ')}` : '',
          v.soon.length ? `Expiring soon: ${v.soon.slice(0, 8).join(', ')}` : '',
        ]
          .filter(Boolean)
          .join('. '),
        link: '/inventory',
      });
    }
    if (expired[1]) this.logger.log(`Took ${expired[1]} expired variants off sale`);
    return { expired: expired[1] ?? 0, expiringSoon: soon.length };
  }

  /** Hourly: orders a seller still hasn't accepted go to staff (and the seller gets a reminder). */
  @Cron(CronExpression.EVERY_HOUR, { name: 'order-acceptance' })
  async acceptanceEscalation(): Promise<number> {
    const rows = (await this.dataSource.query(
      `UPDATE vendor_orders vo SET "acceptanceEscalatedAt" = now()
         FROM orders o
        WHERE o.id = vo."orderId" AND vo.status = 'pending' AND vo."acceptanceEscalatedAt" IS NULL
          AND COALESCE(o."placedAt", vo."createdAt") < now() - make_interval(hours => $1)
          AND NOT (o."paymentMethod" = 'cod' AND o."riskScore" >= 70 AND o."riskReviewedAt" IS NULL)
       RETURNING vo.id, vo."vendorOrderNumber", vo."vendorId"`,
      [this.acceptSlaHours],
    )) as [{ id: string; vendorOrderNumber: string; vendorId: string }[], number];
    const late = rows[0] ?? [];
    for (const vo of late) {
      const [o] = (await this.dataSource.query(`SELECT "ownerId" FROM vendors WHERE id = $1`, [vo.vendorId])) as {
        ownerId: string;
      }[];
      if (o) {
        void this.notifications.toUser(o.ownerId, {
          type: 'order.accept_reminder',
          title: `Please accept ${vo.vendorOrderNumber}`,
          body: 'The customer is waiting. Confirm it, or cancel with a reason if you cannot fulfil it.',
          link: `/orders?id=${vo.id}`,
        });
      }
    }
    if (late.length) {
      void this.notifications.toStaff({
        type: 'order.not_accepted',
        title: `${late.length} order${late.length === 1 ? '' : 's'} not accepted for ${this.acceptSlaHours} h`,
        body: late
          .slice(0, 5)
          .map((v) => v.vendorOrderNumber)
          .join(', '),
        link: '/orders?attention=stale',
      });
    }
    return late.length;
  }

  /** Hourly: mark packages not shipped within the dispatch window (seller performance), and tell the seller. */
  @Cron(CronExpression.EVERY_HOUR, { name: 'late-dispatch' })
  async lateDispatch(): Promise<number> {
    const late = (await this.dataSource.query(
      `UPDATE vendor_orders vo SET "dispatchLateAt" = now()
         FROM orders o
        WHERE o.id = vo."orderId" AND vo."dispatchLateAt" IS NULL AND vo.status IN ('pending', 'confirmed', 'processing')
          AND COALESCE(o."placedAt", vo."createdAt") < now() - make_interval(hours => $1)
          AND NOT (o."paymentMethod" = 'cod' AND o."riskScore" >= 70 AND o."riskReviewedAt" IS NULL)
       RETURNING vo.id, vo."vendorOrderNumber", vo."vendorId"`,
      [this.dispatchSlaHours],
    )) as [{ id: string; vendorOrderNumber: string; vendorId: string }[], number];
    for (const vo of late[0] ?? []) {
      const [o] = (await this.dataSource.query(`SELECT "ownerId" FROM vendors WHERE id = $1`, [vo.vendorId])) as {
        ownerId: string;
      }[];
      if (o) {
        void this.notifications.toUser(o.ownerId, {
          type: 'order.late',
          title: `${vo.vendorOrderNumber} is late`,
          body: `Ship it now: orders must leave within ${this.dispatchSlaHours} hours. Late dispatches count against your store rating.`,
          link: `/orders?id=${vo.id}`,
        });
      }
    }
    return late[1] ?? 0;
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('trust')
@Controller()
export class ComplianceController {
  constructor(private readonly compliance: ComplianceService) {}

  // ----- public / customer -----
  @Public()
  @Get('seller-agreement')
  async agreement() {
    return (
      (await this.compliance.currentAgreement()) ?? { version: 0, title: 'Seller agreement', body: '', summary: null }
    );
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Post('products/:id/report')
  report(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: ProductReportDto) {
    return this.compliance.report(user.id, id, dto);
  }

  // ----- seller (owner; works before approval) -----
  @Roles(Role.VENDOR, Role.CUSTOMER)
  @Get('vendor/agreement')
  async myAgreement(@CurrentUser() user: AuthUser) {
    const v = await this.compliance.ownedVendor(user.id);
    if (!v) {
      const current = await this.compliance.currentAgreement();
      return { current, acceptedVersion: null, acceptedAt: null, required: Boolean(current), owner: false };
    }
    return { ...(await this.compliance.agreementStatus(v.id)), owner: true };
  }

  @Roles(Role.VENDOR, Role.CUSTOMER)
  @Post('vendor/agreement/accept')
  accept(@CurrentUser() user: AuthUser, @Body() dto: AcceptAgreementDto, @Req() req: Request) {
    return this.compliance.accept(user.id, dto, req);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.products')
  @Get('vendor/inventory/:variantId/prices')
  myPrices(@CurrentVendor() vendor: VendorContext, @Param('variantId', uuid) id: string) {
    return this.compliance.priceHistory(id, vendor.id);
  }

  // ----- staff -----
  @Roles(...STAFF_ROLES)
  @Can('vendors.view', 'settings.manage')
  @Get('admin/seller-agreements')
  agreements() {
    return this.compliance.agreements();
  }

  @Roles(...STAFF_ROLES)
  @Can('settings.manage')
  @Post('admin/seller-agreements')
  publish(@CurrentUser() user: AuthUser, @Body() dto: PublishAgreementDto) {
    return this.compliance.publishAgreement(dto, user);
  }

  @Roles(...STAFF_ROLES)
  @Can('vendors.view')
  @Get('admin/vendors/:id/agreement')
  vendorAgreement(@Param('id', uuid) id: string) {
    return this.compliance.vendorAcceptances(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate', 'products.moderate')
  @Get('admin/product-reports')
  reports(@Query('status') status?: string) {
    return this.compliance.reports(status === 'resolved' || status === 'dismissed' ? status : 'open');
  }

  @Roles(...STAFF_ROLES)
  @Can('products.moderate')
  @Patch('admin/product-reports/:productId')
  resolve(@CurrentUser() user: AuthUser, @Param('productId', uuid) id: string, @Body() dto: ResolveReportDto) {
    return this.compliance.resolve(id, dto, user);
  }

  @Roles(...STAFF_ROLES)
  @Can('inventory.view', 'products.view')
  @Get('admin/inventory/:variantId/prices')
  prices(@Param('variantId', uuid) id: string) {
    return this.compliance.priceHistory(id);
  }
}

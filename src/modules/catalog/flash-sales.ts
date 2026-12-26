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
  UseGuards,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsDateString, IsInt, IsNumber, IsOptional, IsString, IsUrl, IsUUID, Length, Matches, Max, MaxLength, Min } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Public, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { EdgeCache } from '../infra/cache-control.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CommissionService } from './commission.service.js';

// ---------- rules (pure, unit-tested) ----------

export type SalePhase = 'upcoming' | 'live' | 'ended' | 'cancelled';

export function salePhase(s: { startsAt: Date; endsAt: Date; cancelledAt: Date | null }, now = new Date()): SalePhase {
  if (s.cancelledAt) return 'cancelled';
  if (now < s.startsAt) return 'upcoming';
  if (now < s.endsAt) return 'live';
  return 'ended';
}

/** The sale price must be a real discount on the seller's current price, of at least the sale's minimum. */
export function checkSalePrice(currentVendorPrice: number, saleVendorPrice: number, minDiscountPercent: number): string | null {
  if (!Number.isInteger(saleVendorPrice) || saleVendorPrice <= 0) return 'Enter a sale price';
  if (saleVendorPrice >= currentVendorPrice) return 'The sale price must be lower than your current price';
  const max = Math.floor((currentVendorPrice * (100 - minDiscountPercent)) / 100);
  if (saleVendorPrice > max) return `This sale needs at least ${minDiscountPercent}% off: ${max / 100} or less`;
  return null;
}

/** Joining stops 10 minutes before the end so the price can be applied for a meaningful time. */
export const JOIN_CUTOFF_MS = 10 * 60_000;

// ---------- DTOs ----------

class SaleDto {
  @ApiProperty() @trim() @IsString() @Length(3, 120) title: string;
  @ApiProperty() @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: 'Use lowercase letters, numbers and dashes' }) @MaxLength(80) slug: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsUrl({ require_protocol: true, protocols: ['https'] }) @MaxLength(512) bannerUrl?: string;
  @ApiProperty() @IsDateString() startsAt: string;
  @ApiProperty() @IsDateString() endsAt: string;
  @ApiPropertyOptional({ default: 10 }) @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(90) minDiscountPercent?: number;
}
class UpdateSaleDto {
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @Length(3, 120) title?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsUrl({ require_protocol: true, protocols: ['https'] }) @MaxLength(512) bannerUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() endsAt?: string;
}
class JoinDto {
  @ApiProperty() @IsUUID() variantId: string;
  @ApiProperty({ description: 'Your sale price (what you enter normally: selling price, or what you receive in markup mode), paise' })
  @IsInt()
  @Min(1)
  salePrice: number;
  @ApiPropertyOptional({ description: 'Units at the sale price; empty = all stock' }) @IsOptional() @IsInt() @Min(1) @Max(100_000) quantityLimit?: number;
}

type SaleRow = { id: string; title: string; slug: string; description: string | null; bannerUrl: string | null; startsAt: Date; endsAt: Date; minDiscountPercent: number; cancelledAt: Date | null };

// ---------- service ----------

@Injectable()
export class FlashSalesService {
  private readonly logger = new Logger(FlashSalesService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly commission: CommissionService,
    private readonly audit: AuditService,
  ) {}

  private async sale(id: string, m: EntityManager | DataSource = this.dataSource, lock = false): Promise<SaleRow> {
    const [s] = (await m.query(
      `SELECT id, title, slug, description, "bannerUrl", "startsAt", "endsAt", "minDiscountPercent"::float AS "minDiscountPercent", "cancelledAt"
       FROM flash_sales WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`,
      [id],
    )) as SaleRow[];
    if (!s) throw new NotFoundException('Sale not found');
    return s;
  }

  // ----- staff -----

  async create(actor: AuthUser, dto: SaleDto) {
    const startsAt = new Date(dto.startsAt);
    const endsAt = new Date(dto.endsAt);
    if (!(endsAt > startsAt)) throw new BadRequestException('The sale must end after it starts');
    if (endsAt.getTime() - startsAt.getTime() > 14 * 86_400_000) throw new BadRequestException('A flash sale can run for at most 14 days');
    if (endsAt < new Date()) throw new BadRequestException('That window is already over');
    const [row] = (await this.dataSource.query(
      `INSERT INTO flash_sales (title, slug, description, "bannerUrl", "startsAt", "endsAt", "minDiscountPercent", "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [dto.title, dto.slug, dto.description ?? null, dto.bannerUrl ?? null, startsAt, endsAt, dto.minDiscountPercent ?? 10, actor.id],
    )) as { id: string }[];
    this.audit.record({ action: 'flash_sale.created', entityType: 'flash_sale', entityId: row!.id, metadata: { by: actor.id, startsAt, endsAt } });
    return this.adminGet(row!.id);
  }

  async update(actor: AuthUser, id: string, dto: UpdateSaleDto) {
    await this.dataSource.transaction(async (m) => {
      const s = await this.sale(id, m, true);
      const phase = salePhase(s);
      if (phase === 'ended' || phase === 'cancelled') throw new BadRequestException('This sale is over');
      const startsAt = dto.startsAt ? new Date(dto.startsAt) : s.startsAt;
      const endsAt = dto.endsAt ? new Date(dto.endsAt) : s.endsAt;
      if (phase === 'live' && dto.startsAt && startsAt.getTime() !== new Date(s.startsAt).getTime())
        throw new BadRequestException("A live sale's start can't change; end it early by setting the end time");
      if (!(endsAt > startsAt)) throw new BadRequestException('The sale must end after it starts');
      await m.query(
        `UPDATE flash_sales SET title = COALESCE($2, title), description = COALESCE($3, description), "bannerUrl" = COALESCE($4, "bannerUrl"),
           "startsAt" = $5, "endsAt" = $6 WHERE id = $1`,
        [id, dto.title ?? null, dto.description ?? null, dto.bannerUrl ?? null, startsAt, endsAt],
      );
    });
    this.audit.record({ action: 'flash_sale.updated', entityType: 'flash_sale', entityId: id, metadata: { by: actor.id, ...dto } });
    await this.tick();
    return this.adminGet(id);
  }

  async cancel(actor: AuthUser, id: string) {
    await this.dataSource.query(`UPDATE flash_sales SET "cancelledAt" = now() WHERE id = $1 AND "cancelledAt" IS NULL`, [id]);
    this.audit.record({ action: 'flash_sale.cancelled', entityType: 'flash_sale', entityId: id, metadata: { by: actor.id } });
    await this.tick(); // live prices go back now, not at the next minute
    return this.adminGet(id);
  }

  async adminList() {
    const rows = (await this.dataSource.query(
      `SELECT s.id, s.title, s.slug, s."startsAt", s."endsAt", s."minDiscountPercent"::float AS "minDiscountPercent", s."cancelledAt",
              COUNT(i.id) FILTER (WHERE i.state IN ('joined', 'live', 'ended'))::int AS items,
              COUNT(DISTINCT i."vendorId") FILTER (WHERE i.state IN ('joined', 'live', 'ended'))::int AS sellers,
              COALESCE(SUM(i."soldCount"), 0)::int AS sold
       FROM flash_sales s LEFT JOIN flash_sale_items i ON i."saleId" = s.id
       GROUP BY s.id ORDER BY s."startsAt" DESC LIMIT 200`,
    )) as (SaleRow & Record<string, unknown>)[];
    return rows.map((r) => ({ ...r, phase: salePhase(r) }));
  }

  async adminGet(id: string) {
    const s = await this.sale(id);
    return { ...s, phase: salePhase(s), items: await this.items('i."saleId" = $1', [id]) };
  }

  /** Staff remove an entry (e.g. a misleading price). A live one goes back to its normal price now. */
  async removeItem(actor: AuthUser, itemId: string) {
    const [it] = (await this.dataSource.query(`SELECT state FROM flash_sale_items WHERE id = $1`, [itemId])) as { state: string }[];
    if (!it) throw new NotFoundException('Entry not found');
    if (it.state === 'joined') await this.dataSource.query(`UPDATE flash_sale_items SET state = 'removed', "endReason" = 'removed' WHERE id = $1`, [itemId]);
    else if (it.state === 'live') await this.endItems([itemId], 'removed');
    this.audit.record({ action: 'flash_sale.item_removed', entityType: 'flash_sale_item', entityId: itemId, metadata: { by: actor.id } });
    return { ok: true };
  }

  private async items(where: string, params: unknown[]) {
    const rows = (await this.dataSource.query(
      `SELECT i.id, i."saleId", i."variantId", i."productId", i."vendorId", i."saleVendorPrice"::bigint AS "saleVendorPrice",
              i."originalVendorPrice"::bigint AS "originalVendorPrice", i."quantityLimit", i."soldCount", i.state, i."endReason",
              i."appliedAt", i."revertedAt", p.name AS "productName", p.slug, v.title AS "variantTitle", v.sku,
              v."vendorPrice"::bigint AS "currentVendorPrice", v.price::bigint AS "customerPrice", v.stock, s."storeName",
              fs.title AS "saleTitle", fs."startsAt" AS "saleStartsAt", fs."endsAt" AS "saleEndsAt"
       FROM flash_sale_items i JOIN products p ON p.id = i."productId" JOIN product_variants v ON v.id = i."variantId"
       JOIN vendors s ON s.id = i."vendorId" JOIN flash_sales fs ON fs.id = i."saleId" WHERE ${where} ORDER BY i."createdAt"`,
      params,
    )) as Record<string, unknown>[];
    const n = ['saleVendorPrice', 'originalVendorPrice', 'currentVendorPrice', 'customerPrice'];
    return rows.map((r) => {
      for (const k of n) if (r[k] !== null) r[k] = Number(r[k]);
      return r;
    });
  }

  // ----- sellers -----

  /** Sales a seller can still join, plus what they've entered. */
  async vendorOverview(vendorId: string) {
    const sales = (await this.dataSource.query(
      `SELECT id, title, slug, description, "startsAt", "endsAt", "minDiscountPercent"::float AS "minDiscountPercent", "cancelledAt"
       FROM flash_sales WHERE "cancelledAt" IS NULL AND "endsAt" > now() + make_interval(secs => $1) ORDER BY "startsAt"`,
      [JOIN_CUTOFF_MS / 1000],
    )) as SaleRow[];
    return {
      sales: sales.map((s) => ({ ...s, phase: salePhase(s) })),
      entries: await this.items('i."vendorId" = $1 AND i.state <> \'removed\' AND i."createdAt" > now() - interval \'90 days\'', [vendorId]),
    };
  }

  async join(vendor: VendorContext, saleId: string, dto: JoinDto) {
    const id = await this.dataSource.transaction(async (m) => {
      const s = await this.sale(saleId, m);
      const phase = salePhase(s);
      if (phase === 'cancelled' || phase === 'ended' || new Date(s.endsAt).getTime() - Date.now() < JOIN_CUTOFF_MS)
        throw new BadRequestException('This sale is closed for new entries');
      const [v] = (await m.query(
        `SELECT v.id, v."productId", v."vendorPrice"::bigint AS "vendorPrice", v."isActive", p.status, p."vendorId"
         FROM product_variants v JOIN products p ON p.id = v."productId" WHERE v.id = $1 FOR UPDATE OF v`,
        [dto.variantId],
      )) as { id: string; productId: string; vendorPrice: string; isActive: boolean; status: string; vendorId: string }[];
      if (!v || v.vendorId !== vendor.id) throw new NotFoundException('Variant not found');
      if (v.status !== 'active' || !v.isActive) throw new BadRequestException('Only live listings can join a sale');
      const err = checkSalePrice(Number(v.vendorPrice), dto.salePrice, s.minDiscountPercent);
      if (err) throw new BadRequestException(err);
      // Not in another sale whose window overlaps this one.
      const [clash] = (await m.query(
        `SELECT o.title FROM flash_sale_items i JOIN flash_sales o ON o.id = i."saleId"
         WHERE i."variantId" = $1 AND i."saleId" <> $2 AND i.state IN ('joined', 'live') AND o."cancelledAt" IS NULL
           AND o."startsAt" < $4 AND o."endsAt" > $3 LIMIT 1`,
        [v.id, saleId, s.startsAt, s.endsAt],
      )) as { title: string }[];
      if (clash) throw new BadRequestException(`This item is already in "${clash.title}" at the same time`);
      const [row] = (await m.query(
        `INSERT INTO flash_sale_items ("saleId", "variantId", "productId", "vendorId", "saleVendorPrice", "quantityLimit")
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT ("saleId", "variantId") DO UPDATE SET "saleVendorPrice" = EXCLUDED."saleVendorPrice", "quantityLimit" = EXCLUDED."quantityLimit",
           state = 'joined', "endReason" = NULL
           WHERE flash_sale_items.state IN ('joined', 'removed')
         RETURNING id`,
        [saleId, v.id, v.productId, vendor.id, dto.salePrice, dto.quantityLimit ?? null],
      )) as { id: string }[];
      if (!row) throw new BadRequestException('This item is already live in the sale; leave the sale to change it');
      return row.id;
    });
    this.audit.record({ action: 'flash_sale.joined', entityType: 'flash_sale_item', entityId: id, metadata: { vendorId: vendor.id, ...dto } });
    await this.tick();
    return { id };
  }

  async leave(vendor: VendorContext, itemId: string) {
    const [it] = (await this.dataSource.query(`SELECT state FROM flash_sale_items WHERE id = $1 AND "vendorId" = $2`, [itemId, vendor.id])) as { state: string }[];
    if (!it) throw new NotFoundException('Entry not found');
    if (it.state === 'joined') await this.dataSource.query(`UPDATE flash_sale_items SET state = 'removed', "endReason" = 'seller_left' WHERE id = $1`, [itemId]);
    else if (it.state === 'live') await this.endItems([itemId], 'seller_left');
    return { ok: true };
  }

  // ----- storefront -----

  /** The live sale(s) with their items, and the next upcoming one. Prices are the real current prices. */
  async publicActive() {
    const live = (await this.dataSource.query(
      `SELECT id, title, slug, description, "bannerUrl", "startsAt", "endsAt" FROM flash_sales
       WHERE "cancelledAt" IS NULL AND "startsAt" <= now() AND "endsAt" > now() ORDER BY "endsAt" LIMIT 3`,
    )) as SaleRow[];
    const [next] = (await this.dataSource.query(
      `SELECT id, title, slug, "startsAt", "endsAt" FROM flash_sales WHERE "cancelledAt" IS NULL AND "startsAt" > now() ORDER BY "startsAt" LIMIT 1`,
    )) as SaleRow[];
    const sales = [];
    for (const s of live) {
      const items = (await this.dataSource.query(
        `SELECT p.id AS "productId", p.slug, p.name, p.images->0->>'url' AS image, v.id AS "variantId", v.title AS "variantTitle",
                v.price::bigint AS price, v."compareAtPrice"::bigint AS "compareAtPrice", v.stock > 0 AS "inStock",
                i."quantityLimit", i."soldCount", s."storeName"
         FROM flash_sale_items i JOIN products p ON p.id = i."productId" AND p.status = 'active'
         JOIN product_variants v ON v.id = i."variantId" AND v."isActive"
         JOIN vendors s ON s.id = i."vendorId" AND s.status = 'approved'
         WHERE i."saleId" = $1 AND i.state = 'live' ORDER BY (v.stock > 0) DESC, i."soldCount" DESC LIMIT 60`,
        [s.id],
      )) as Record<string, unknown>[];
      sales.push({ ...s, items: items.map((r) => ({ ...r, price: Number(r.price), compareAtPrice: r.compareAtPrice === null ? null : Number(r.compareAtPrice) })) });
    }
    return { sales: sales.filter((s) => s.items.length), next: next ?? null, serverTime: new Date() };
  }

  // ----- the job -----

  /** Every minute: start entries whose sale began, end those whose sale ended, was cancelled or sold out. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'flash-sales' })
  async tick(): Promise<{ started: number; ended: number }> {
    let started = 0;
    let ended = 0;
    try {
      const due = (await this.dataSource.query(
        `SELECT i.id FROM flash_sale_items i JOIN flash_sales s ON s.id = i."saleId"
         WHERE i.state = 'live' AND (s."cancelledAt" IS NOT NULL OR s."endsAt" <= now() OR (i."quantityLimit" IS NOT NULL AND i."soldCount" >= i."quantityLimit"))`,
      )) as { id: string }[];
      if (due.length) ended = await this.endItems(due.map((d) => d.id), 'auto');
      const ready = (await this.dataSource.query(
        `SELECT i.id FROM flash_sale_items i JOIN flash_sales s ON s.id = i."saleId"
         WHERE i.state = 'joined' AND s."cancelledAt" IS NULL AND s."startsAt" <= now() AND s."endsAt" > now() LIMIT 500`,
      )) as { id: string }[];
      if (ready.length) started = await this.startItems(ready.map((r) => r.id));
      // Entries of sales that ended before they could start are closed without touching prices.
      await this.dataSource.query(
        `UPDATE flash_sale_items i SET state = 'ended', "endReason" = 'not_started' FROM flash_sales s
         WHERE s.id = i."saleId" AND i.state = 'joined' AND (s."cancelledAt" IS NOT NULL OR s."endsAt" <= now())`,
      );
    } catch (err) {
      this.logger.error(`Flash sale job failed: ${(err as Error).message}`);
    }
    return { started, ended };
  }

  private async startItems(ids: string[]): Promise<number> {
    const touched = new Set<string>();
    await this.dataSource.transaction(async (m) => {
      await m.query(`SELECT set_config('app.flash_sale', 'on', true)`);
      const rows = (await m.query(
        `SELECT i.id, i."variantId", i."productId", i."saleVendorPrice"::bigint AS sale, v."vendorPrice"::bigint AS current, v."isActive", p.status
         FROM flash_sale_items i JOIN product_variants v ON v.id = i."variantId" JOIN products p ON p.id = i."productId"
         WHERE i.id = ANY($1::uuid[]) AND i.state = 'joined' FOR UPDATE OF i, v SKIP LOCKED`,
        [ids],
      )) as { id: string; variantId: string; productId: string; sale: string; current: string; isActive: boolean; status: string }[];
      for (const r of rows) {
        // The seller may have lowered their own price below the sale price since joining.
        const reason = !r.isActive || r.status !== 'active' ? 'not_live' : Number(r.sale) >= Number(r.current) ? 'price_not_lower' : null;
        if (reason) {
          await m.query(`UPDATE flash_sale_items SET state = 'ended', "endReason" = $2 WHERE id = $1`, [r.id, reason]);
          continue;
        }
        const [busy] = (await m.query(`SELECT 1 FROM flash_sale_items WHERE "variantId" = $1 AND state = 'live'`, [r.variantId])) as unknown[];
        if (busy) continue; // still live in an earlier sale; tried again next minute
        await m.query(`UPDATE product_variants SET "vendorPrice" = $2 WHERE id = $1`, [r.variantId, r.sale]);
        await m.query(
          `UPDATE flash_sale_items SET state = 'live', "originalVendorPrice" = $2, "appliedAt" = now() WHERE id = $1`,
          [r.id, r.current],
        );
        touched.add(r.productId);
      }
    });
    if (touched.size) await this.commission.reprice([...touched]);
    return touched.size;
  }

  /** Puts the original seller price back. Safe to call twice: only live entries are touched. */
  async endItems(ids: string[], reason: string): Promise<number> {
    const touched = new Set<string>();
    let n = 0;
    await this.dataSource.transaction(async (m) => {
      await m.query(`SELECT set_config('app.flash_sale', 'on', true)`);
      const rows = (await m.query(
        `SELECT i.id, i."variantId", i."productId", i."originalVendorPrice"::bigint AS original, i."quantityLimit", i."soldCount", s."endsAt", s."cancelledAt"
         FROM flash_sale_items i JOIN flash_sales s ON s.id = i."saleId"
         WHERE i.id = ANY($1::uuid[]) AND i.state = 'live' FOR UPDATE OF i SKIP LOCKED`,
        [ids],
      )) as { id: string; variantId: string; productId: string; original: string | null; quantityLimit: number | null; soldCount: number; endsAt: Date; cancelledAt: Date | null }[];
      for (const r of rows) {
        if (r.original !== null) await m.query(`UPDATE product_variants SET "vendorPrice" = $2 WHERE id = $1`, [r.variantId, r.original]);
        const why =
          reason !== 'auto' ? reason : r.cancelledAt ? 'cancelled' : r.quantityLimit !== null && r.soldCount >= r.quantityLimit ? 'sold_out' : 'ended';
        await m.query(`UPDATE flash_sale_items SET state = 'ended', "endReason" = $2, "revertedAt" = now() WHERE id = $1`, [r.id, why]);
        touched.add(r.productId);
        n++;
      }
    });
    if (touched.size) await this.commission.reprice([...touched]);
    return n;
  }
}

// ---------- API ----------

@ApiTags('flash sales')
@Controller()
export class FlashSalesController {
  constructor(private readonly sales: FlashSalesService) {}

  @Public()
  @EdgeCache(30, 30)
  @Get('flash-sales/active')
  active() {
    return this.sales.publicActive();
  }

  // staff
  @Roles(...STAFF_ROLES)
  @Can('coupons.manage', 'products.moderate')
  @Get('admin/flash-sales')
  list() {
    return this.sales.adminList();
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage', 'products.moderate')
  @Get('admin/flash-sales/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.sales.adminGet(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage')
  @Post('admin/flash-sales')
  create(@CurrentUser() user: AuthUser, @Body() dto: SaleDto) {
    return this.sales.create(user, dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage')
  @Patch('admin/flash-sales/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSaleDto) {
    return this.sales.update(user, id, dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage')
  @Post('admin/flash-sales/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.cancel(user, id);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage', 'products.moderate')
  @Post('admin/flash-sale-items/:id/remove')
  removeItem(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.removeItem(user, id);
  }

  // sellers
  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.products')
  @Get('vendor/flash-sales')
  vendorOverview(@CurrentVendor() vendor: VendorContext) {
    return this.sales.vendorOverview(vendor.id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.products')
  @Post('vendor/flash-sales/:id/join')
  join(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: JoinDto) {
    return this.sales.join(vendor, id, dto);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.products')
  @Post('vendor/flash-sale-items/:id/leave')
  leave(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.sales.leave(vendor, id);
  }
}

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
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
import { Cron } from '@nestjs/schedule';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Max, MaxLength, Min } from 'class-validator';
import type { Request } from 'express';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, OptionalUser, Public, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import type { AppConfig } from '../../config/configuration.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { LedgerEntryType } from '../finance/ledger-entry.entity.js';
import { LedgerService } from '../finance/ledger.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CategoriesService } from './categories.service.js';
import { ProductsService } from './products.service.js';
import { ProductQueryDto } from './dto/catalog.dto.js';

/** Ad days follow Indian time, so a seller's daily budget resets at midnight IST. */
const TODAY = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;
export const MIN_BID = 100; // ₹1 per click
export const MAX_BID = 50_000; // ₹500 per click
const TOKEN_TTL_MS = 30 * 60_000;

// ---------- click tokens (pure, unit-tested) ----------

/** A served ad carries a signed token: only real impressions can be clicked, and only for 30 minutes. */
export function signAdToken(secret: string, campaignId: string, bid: number, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ c: campaignId, b: bid, e: now + TOKEN_TTL_MS })).toString('base64url');
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

export function verifyAdToken(
  secret: string,
  token: string,
  now = Date.now(),
): { campaignId: string; bid: number } | null {
  const [body, sig] = token.split('.');
  if (!body || !sig || token.length > 400) return null;
  const expected = createHmac('sha256', secret).update(body).digest();
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString()) as { c?: unknown; b?: unknown; e?: unknown };
    if (typeof p.c !== 'string' || typeof p.b !== 'number' || typeof p.e !== 'number' || p.e < now) return null;
    return { campaignId: p.c, bid: p.b };
  } catch {
    return null;
  }
}

// ---------- DTOs ----------

class CampaignDto {
  @ApiProperty() @IsUUID() productId: string;
  @ApiProperty() @trim() @IsString() @Length(2, 120) name: string;
  @ApiProperty({ description: 'Paise per click' }) @IsInt() @Min(MIN_BID) @Max(MAX_BID) bidPerClick: number;
  @ApiProperty({ description: 'Paise per day (IST)' }) @IsInt() @Min(MIN_BID) @Max(10_000_000) dailyBudget: number;
  @ApiPropertyOptional() @IsOptional() @IsDateString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() endsAt?: string;
}
class UpdateCampaignDto {
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @Length(2, 120) name?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(MIN_BID) @Max(MAX_BID) bidPerClick?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(MIN_BID) @Max(10_000_000) dailyBudget?: number;
  @ApiPropertyOptional({ nullable: true, description: 'null: no end date' }) @IsOptional() @IsDateString() endsAt?:
    string | null;
  @ApiPropertyOptional({ enum: ['active', 'paused', 'ended'] })
  @IsOptional()
  @IsIn(['active', 'paused', 'ended'])
  status?: 'active' | 'paused' | 'ended';
}
class StaffActionDto {
  @ApiProperty({ enum: ['block', 'unblock'] }) @IsIn(['block', 'unblock']) action: 'block' | 'unblock';
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(300) note?: string;
}
class ServeQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(100) search?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() exclude?: string;
  @ApiPropertyOptional({ default: 2 }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(4) limit = 2;
}
class ClickDto {
  @ApiProperty() @IsString() @Length(20, 400) token: string;
}

type Campaign = {
  id: string;
  vendorId: string;
  productId: string;
  name: string;
  bidPerClick: number;
  dailyBudget: number;
  startsAt: Date;
  endsAt: Date | null;
  status: string;
};

// ---------- service ----------

@Injectable()
export class SponsoredService {
  private readonly logger = new Logger(SponsoredService.name);
  private readonly secret: string;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly products: ProductsService,
    private readonly categories: CategoriesService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    // A key of its own, derived from an existing secret (no new configuration needed).
    this.secret = createHmac('sha256', config.get('auth', { infer: true }).csrfSecret)
      .update('sponsored-click-v1')
      .digest('hex');
  }

  // ----- sellers -----

  async vendorList(vendorId: string) {
    return this.list('c."vendorId" = $1', [vendorId]);
  }

  private async list(where: string, params: unknown[]) {
    const rows = (await this.dataSource.query(
      `SELECT c.id, c."vendorId", c."productId", c.name, c."bidPerClick"::bigint AS "bidPerClick", c."dailyBudget"::bigint AS "dailyBudget",
              c."startsAt", c."endsAt", c.status, c."staffNote", c."createdAt", p.name AS "productName", p.slug, p.status AS "productStatus",
              v."storeName",
              COALESCE(SUM(s.impressions) FILTER (WHERE s.day > ${TODAY} - 30), 0)::int AS impressions30,
              COALESCE(SUM(s.clicks) FILTER (WHERE s.day > ${TODAY} - 30), 0)::int AS clicks30,
              COALESCE(SUM(s.spend) FILTER (WHERE s.day > ${TODAY} - 30), 0)::bigint AS spend30,
              COALESCE(SUM(s.spend) FILTER (WHERE s.day = ${TODAY}), 0)::bigint AS "spendToday",
              COALESCE(SUM(s.spend), 0)::bigint AS "spendTotal"
       FROM ad_campaigns c JOIN products p ON p.id = c."productId" JOIN vendors v ON v.id = c."vendorId"
       LEFT JOIN ad_daily_stats s ON s."campaignId" = c.id
       WHERE ${where} GROUP BY c.id, p.id, v.id ORDER BY c."createdAt" DESC LIMIT 300`,
      params,
    )) as Record<string, unknown>[];
    const n = ['bidPerClick', 'dailyBudget', 'spend30', 'spendToday', 'spendTotal'];
    return rows.map((r) => {
      for (const k of n) r[k] = Number(r[k]);
      return r;
    });
  }

  async create(vendor: VendorContext, actor: AuthUser, dto: CampaignDto) {
    if (dto.dailyBudget < dto.bidPerClick)
      throw new BadRequestException('The daily budget must cover at least one click');
    const [p] = (await this.dataSource.query(`SELECT "vendorId", status FROM products WHERE id = $1`, [
      dto.productId,
    ])) as { vendorId: string; status: string }[];
    if (!p || p.vendorId !== vendor.id) throw new NotFoundException('Product not found');
    if (p.status !== 'active') throw new BadRequestException('Only live listings can be promoted');
    const startsAt = dto.startsAt ? new Date(dto.startsAt) : new Date();
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : null;
    if (endsAt && endsAt <= startsAt) throw new BadRequestException('The campaign must end after it starts');
    if (endsAt && endsAt.getTime() <= Date.now()) throw new BadRequestException('Pick an end date in the future');
    const [row] = (await this.dataSource.query(
      `INSERT INTO ad_campaigns ("vendorId", "productId", name, "bidPerClick", "dailyBudget", "startsAt", "endsAt", "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [vendor.id, dto.productId, dto.name, dto.bidPerClick, dto.dailyBudget, startsAt, endsAt, actor.id],
    )) as { id: string }[];
    this.audit.record({
      action: 'ads.campaign_created',
      entityType: 'ad_campaign',
      entityId: row!.id,
      metadata: { vendorId: vendor.id, ...dto },
    });
    return { id: row!.id };
  }

  async update(vendor: VendorContext, id: string, dto: UpdateCampaignDto) {
    const [c] = (await this.dataSource.query(`SELECT * FROM ad_campaigns WHERE id = $1 AND "vendorId" = $2`, [
      id,
      vendor.id,
    ])) as Campaign[];
    if (!c) throw new NotFoundException('Campaign not found');
    if (c.status === 'blocked')
      throw new BadRequestException('This campaign was stopped by the marketplace; see the note');
    if (c.status === 'ended') throw new BadRequestException('This campaign has ended; create a new one');
    const bid = dto.bidPerClick ?? Number(c.bidPerClick);
    const budget = dto.dailyBudget ?? Number(c.dailyBudget);
    if (budget < bid) throw new BadRequestException('The daily budget must cover at least one click');
    if (dto.endsAt && new Date(dto.endsAt).getTime() <= Date.now())
      throw new BadRequestException('Pick an end date in the future');
    await this.dataSource.query(
      `UPDATE ad_campaigns SET name = COALESCE($2, name), "bidPerClick" = $3, "dailyBudget" = $4,
         "endsAt" = CASE WHEN $7 THEN $5::timestamptz ELSE "endsAt" END,
         status = COALESCE($6, status), "updatedAt" = now() WHERE id = $1`,
      // endsAt: a date sets it, null removes it, left out keeps it.
      [
        id,
        dto.name ?? null,
        bid,
        budget,
        dto.endsAt ? new Date(dto.endsAt) : null,
        dto.status ?? null,
        dto.endsAt !== undefined,
      ],
    );
    this.audit.record({
      action: 'ads.campaign_updated',
      entityType: 'ad_campaign',
      entityId: id,
      metadata: { vendorId: vendor.id, ...dto },
    });
    return { ok: true };
  }

  // ----- staff -----

  adminList() {
    return this.list('true', []);
  }

  async staffAction(actor: AuthUser, id: string, dto: StaffActionDto) {
    if (dto.action === 'block' && (dto.note?.trim().length ?? 0) < 5)
      throw new BadRequestException('Tell the seller why (at least a few words)');
    const rows = (await this.dataSource.query(
      `WITH u AS (UPDATE ad_campaigns SET status = $2, "staffNote" = $3, "updatedAt" = now() WHERE id = $1 AND status <> 'ended' RETURNING id) SELECT id FROM u`,
      [id, dto.action === 'block' ? 'blocked' : 'paused', dto.note ?? null],
    )) as { id: string }[];
    if (!rows.length) throw new NotFoundException('Campaign not found');
    this.audit.record({
      action: `ads.campaign_${dto.action}ed`,
      entityType: 'ad_campaign',
      entityId: id,
      metadata: { by: actor.id, note: dto.note },
    });
    return { ok: true };
  }

  async totals() {
    const [t] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(spend) FILTER (WHERE day = ${TODAY}), 0)::bigint AS today,
              COALESCE(SUM(spend) FILTER (WHERE day > ${TODAY} - 30), 0)::bigint AS last30,
              COALESCE(SUM(clicks) FILTER (WHERE day > ${TODAY} - 30), 0)::int AS clicks30,
              COALESCE(SUM(impressions) FILTER (WHERE day > ${TODAY} - 30), 0)::int AS impressions30
       FROM ad_daily_stats`,
    )) as Record<string, string | number>[];
    return {
      today: Number(t?.today ?? 0),
      last30: Number(t?.last30 ?? 0),
      clicks30: Number(t?.clicks30 ?? 0),
      impressions30: Number(t?.impressions30 ?? 0),
    };
  }

  // ----- serving -----

  /**
   * Up to `limit` sponsored listings for a category or search: live, in stock, approved seller, campaign
   * running and still under today's budget; highest bid first, ties rotated. Counts an impression each.
   */
  async serve(q: ServeQueryDto) {
    if (!q.categoryId && !q.search) return { items: [] };
    const params: unknown[] = [];
    const match: string[] = [];
    if (q.categoryId)
      match.push(`p."categoryId" = ANY($${params.push(await this.categories.withChildren(q.categoryId))}::uuid[])`);
    if (q.search) {
      const words = q.search
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length > 2)
        .slice(0, 5);
      // Every word must appear in the title or in one of the tags.
      const clause = (w: string) => {
        const i = params.push(`%${w.replace(/[%_\\]/g, '\\$&')}%`);
        return `(p.name ILIKE $${i} OR EXISTS (SELECT 1 FROM unnest(p.tags) t WHERE t ILIKE $${i}))`;
      };
      if (words.length) match.push(`(${words.map(clause).join(' AND ')})`);
    }
    if (!match.length) return { items: [] };
    const exclude = q.exclude ? `AND p.id <> $${params.push(q.exclude)}` : '';
    const rows = (await this.dataSource.query(
      `SELECT DISTINCT ON (c."productId") c.id, c."productId", c."bidPerClick"::bigint AS bid, random() AS r
       FROM ad_campaigns c
       JOIN products p ON p.id = c."productId" AND p.status = 'active'
       JOIN vendors v ON v.id = c."vendorId" AND v.status = 'approved'
       LEFT JOIN ad_daily_stats s ON s."campaignId" = c.id AND s.day = ${TODAY}
       WHERE c.status = 'active' AND c."startsAt" <= now() AND (c."endsAt" IS NULL OR c."endsAt" > now())
         AND COALESCE(s.spend, 0) + c."bidPerClick" <= c."dailyBudget"
         AND EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv.stock > 0)
         AND (${match.join(' OR ')}) ${exclude}
       ORDER BY c."productId", c."bidPerClick" DESC
       LIMIT 50`,
      params,
    )) as { id: string; productId: string; bid: string; r: number }[];
    const picked = rows.sort((a, b) => Number(b.bid) - Number(a.bid) || a.r - b.r).slice(0, q.limit);
    if (!picked.length) return { items: [] };
    await this.dataSource.query(
      `INSERT INTO ad_daily_stats ("campaignId", day, impressions) SELECT unnest($1::uuid[]), ${TODAY}, 1
       ON CONFLICT ("campaignId", day) DO UPDATE SET impressions = ad_daily_stats.impressions + 1`,
      [picked.map((p) => p.id)],
    );
    const cards = await this.products.publicList(
      Object.assign(new ProductQueryDto(), { page: 1, limit: picked.length, ids: picked.map((p) => p.productId) }),
    );
    const byId = new Map((cards.items as { id: string }[]).map((c) => [c.id, c]));
    return {
      items: picked
        .filter((p) => byId.has(p.productId))
        .map((p) => ({ product: byId.get(p.productId), token: signAdToken(this.secret, p.id, Number(p.bid)) })),
    };
  }

  /**
   * A click on a served ad. Charged at most once per visitor per campaign per day, never for the seller's
   * own team, never past the daily budget, and at no more than the bid the ad was served with.
   */
  async click(token: string, user: AuthUser | undefined, req: Request) {
    const t = verifyAdToken(this.secret, token);
    if (!t) return { charged: false };
    const visitor = user
      ? `u:${user.id}`
      : `a:${createHash('sha256')
          .update(`${req.ip ?? ''}|${req.get?.('user-agent') ?? ''}`)
          .digest('hex')
          .slice(0, 40)}`;
    const charged = await this.dataSource.transaction(async (m) => {
      const [c] = (await m.query(
        `SELECT c.id, c."bidPerClick"::bigint AS bid, c."dailyBudget"::bigint AS budget, c.status, v."ownerId", c."vendorId"
         FROM ad_campaigns c JOIN vendors v ON v.id = c."vendorId" WHERE c.id = $1`,
        [t.campaignId],
      )) as { id: string; bid: string; budget: string; status: string; ownerId: string; vendorId: string }[];
      if (!c || c.status !== 'active') return 0;
      // The seller's own team never pays for its own clicks.
      if (
        user &&
        (user.id === c.ownerId ||
          (await m.query(`SELECT 1 FROM vendor_members WHERE "userId" = $1 AND "vendorId" = $2`, [user.id, c.vendorId]))
            .length)
      )
        return 0;
      await m.query(`INSERT INTO ad_daily_stats ("campaignId", day) VALUES ($1, ${TODAY}) ON CONFLICT DO NOTHING`, [
        c.id,
      ]);
      const [s] = (await m.query(
        `SELECT spend::bigint AS spend FROM ad_daily_stats WHERE "campaignId" = $1 AND day = ${TODAY} FOR UPDATE`,
        [c.id],
      )) as { spend: string }[];
      const price = Math.min(t.bid, Number(c.bid));
      const amount = Number(s?.spend ?? 0) + price <= Number(c.budget) ? price : 0;
      const ins = (await m.query(
        `INSERT INTO ad_clicks ("campaignId", day, visitor, charged) VALUES ($1, ${TODAY}, $2, $3) ON CONFLICT DO NOTHING RETURNING charged`,
        [c.id, visitor, amount],
      )) as unknown[];
      if (!ins.length) return 0; // repeat click today: free
      await m.query(
        `UPDATE ad_daily_stats SET clicks = clicks + 1, spend = spend + $2 WHERE "campaignId" = $1 AND day = ${TODAY}`,
        [c.id, amount],
      );
      return amount;
    });
    return { charged: charged > 0 };
  }

  // ----- billing -----

  /** 00:30 IST: post each finished day's spend once to the seller's ledger (idempotent per campaign-day). */
  @Cron('0 0 19 * * *', { name: 'sponsored-billing', timeZone: 'UTC' })
  async postSpend(): Promise<number> {
    const due = (await this.dataSource.query(
      `SELECT s."campaignId", to_char(s.day, 'YYYY-MM-DD') AS day FROM ad_daily_stats s WHERE s."postedAt" IS NULL AND s.spend > 0 AND s.day < ${TODAY} LIMIT 2000`,
    )) as { campaignId: string; day: string }[];
    let posted = 0;
    for (const d of due) {
      try {
        await this.dataSource.transaction(async (m) => {
          const [s] = (await m.query(
            `SELECT s.spend::bigint AS spend, c."vendorId", c.name FROM ad_daily_stats s JOIN ad_campaigns c ON c.id = s."campaignId"
             WHERE s."campaignId" = $1 AND s.day = $2 AND s."postedAt" IS NULL FOR UPDATE OF s`,
            [d.campaignId, d.day],
          )) as { spend: string; vendorId: string; name: string }[];
          if (!s || Number(s.spend) <= 0) return;
          await this.ledger.post(m, {
            vendorId: s.vendorId,
            type: LedgerEntryType.ADVERTISING,
            amount: -Number(s.spend),
            note: `Sponsored products ${d.day}: ${s.name}`.slice(0, 300),
          });
          await m.query(`UPDATE ad_daily_stats SET "postedAt" = now() WHERE "campaignId" = $1 AND day = $2`, [
            d.campaignId,
            d.day,
          ]);
          posted++;
        });
      } catch (err) {
        this.logger.error(`Ad spend posting failed for ${d.campaignId} ${d.day}: ${(err as Error).message}`);
      }
    }
    // Campaigns past their end date are closed.
    await this.dataSource.query(
      `UPDATE ad_campaigns SET status = 'ended', "updatedAt" = now() WHERE status IN ('active', 'paused') AND "endsAt" <= now()`,
    );
    return posted;
  }
}

// ---------- API ----------

@ApiTags('sponsored products')
@Controller()
export class SponsoredController {
  constructor(private readonly ads: SponsoredService) {}

  /** Not cached: every response counts impressions and carries fresh click tokens. */
  @Public()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Get('ads/sponsored')
  serve(@Query() q: ServeQueryDto) {
    return this.ads.serve(q);
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('ads/click')
  click(@Body() dto: ClickDto, @OptionalUser() user: AuthUser | undefined, @Req() req: Request) {
    return this.ads.click(dto.token, user, req);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.products')
  @Get('vendor/ads/campaigns')
  vendorList(@CurrentVendor() vendor: VendorContext) {
    return this.ads.vendorList(vendor.id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.payouts')
  @Post('vendor/ads/campaigns')
  create(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Body() dto: CampaignDto) {
    return this.ads.create(vendor, user, dto);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.payouts')
  @Patch('vendor/ads/campaigns/:id')
  update(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCampaignDto,
  ) {
    return this.ads.update(vendor, id, dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage', 'finance.view')
  @Get('admin/ads/campaigns')
  adminList() {
    return this.ads.adminList();
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage', 'finance.view')
  @Get('admin/ads/totals')
  totals() {
    return this.ads.totals();
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage')
  @Post('admin/ads/campaigns/:id/action')
  staffAction(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StaffActionDto) {
    return this.ads.staffAction(user, id, dto);
  }
}

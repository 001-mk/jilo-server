import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags, PartialType } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import sanitizeHtml from 'sanitize-html';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Public, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { SANITIZE } from '../content/content.service.js';
import { EdgeCache } from '../infra/cache-control.js';
import { StorageService } from '../uploads/storage.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

// ---------------- DTOs ----------------

export const STORE_SECTIONS = [
  'banners',
  'offers',
  'featured',
  'categories',
  'new',
  'bestsellers',
  'deals',
  'reviews',
] as const;
const INTERNAL_LINK = /^\/[\w\-/?=&%.#]*$/;

class StoreSocialDto {
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) instagram?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) facebook?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) youtube?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) website?: string;
  @IsOptional() @Matches(/^\+?[0-9 ]{10,15}$/) whatsapp?: string;
}

export class StorefrontDto {
  @ApiPropertyOptional({ example: '#1E7F4F' })
  @IsOptional()
  @Matches(/^#[0-9a-fA-F]{6}$/, { message: 'Use a colour like #1E7F4F' })
  themeColor?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) tagline?: string;
  @ApiPropertyOptional({ description: 'Strip at the top of the shop' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(160)
  announcement?: string;
  @ApiPropertyOptional({ description: 'HTML, sanitised' }) @IsOptional() @IsString() @MaxLength(20_000) about?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20_000) shippingPolicy?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20_000) returnPolicy?: string;
  @ApiPropertyOptional({ enum: STORE_SECTIONS, isArray: true, description: 'Home sections in display order' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(STORE_SECTIONS.length)
  @IsIn(STORE_SECTIONS, { each: true })
  sections?: (typeof STORE_SECTIONS)[number][];
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsUUID('all', { each: true })
  featuredProductIds?: string[];
  @ApiPropertyOptional({ type: [String], description: 'Categories in the shop menu, in order (empty = automatic)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(8)
  @IsUUID('all', { each: true })
  menuCategoryIds?: string[];
  @ApiPropertyOptional()
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => StoreSocialDto)
  social?: StoreSocialDto;
}

export class StoreBannerDto {
  @ApiProperty() @IsString() @MaxLength(512) imageUrl: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) mobileImageUrl?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(80) title?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(160) subtitle?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(30) ctaLabel?: string;
  @ApiPropertyOptional({ description: 'Path on this site, e.g. /products?product_id=… or /store/my-shop?tab=products' })
  @IsOptional()
  @Matches(INTERNAL_LINK, { message: 'Use a link on this site, starting with /' })
  @MaxLength(200)
  link?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(100) position?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsDateString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() endsAt?: string;
}
export class UpdateStoreBannerDto extends PartialType(StoreBannerDto) {}
export class HideBannerDto {
  @ApiProperty() @IsBoolean() hidden: boolean;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(300) reason?: string;
}
export class StoreDirectoryQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['popular', 'rating', 'newest', 'name'] })
  @IsOptional()
  @IsIn(['popular', 'rating', 'newest', 'name'])
  sort?: string;
}

const DEFAULTS = {
  themeColor: '#FF7900',
  tagline: null,
  announcement: null,
  about: '',
  shippingPolicy: '',
  returnPolicy: '',
  sections: ['banners', 'offers', 'featured', 'categories', 'new', 'bestsellers', 'reviews'],
  featuredProductIds: [] as string[],
  menuCategoryIds: [] as string[],
  social: {},
};
type ShopCategory = { id: string; name: string; slug: string; imageUrl: string | null; products: number };
const shopMenu = (all: ShopCategory[], chosen: string[] = []) => {
  const picked = chosen.map((id) => all.find((c) => c.id === id)).filter((c): c is ShopCategory => Boolean(c));
  return (picked.length ? picked : all.slice(0, 6)).map(({ id, name, slug, products }) => ({ id, name, slug, products }));
};
/** Categories (with live-product counts) in which a shop sells; the menu may only use these. */
const SHOP_CATEGORIES = `SELECT c.id, c.name, c.slug, c."imageUrl", COUNT(p.id)::int AS products FROM products p JOIN categories c ON c.id = p."categoryId"
  WHERE p."vendorId" = $1 AND p.status = 'active' GROUP BY c.id ORDER BY COUNT(p.id) DESC, c.name`;
const MAX_BANNERS = 8;
const ACTIVE_BANNER = `b."isActive" AND NOT b."hiddenByAdmin" AND (b."startsAt" IS NULL OR b."startsAt" <= now()) AND (b."endsAt" IS NULL OR b."endsAt" > now())`;

/**
 * Seller shop pages. Each approved store has its own page (/store/:slug) with its theme colour, banners,
 * offers (its public coupons and discounted products), featured products, categories, about and policies.
 */
@Injectable()
export class StorefrontService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  private async design(vendorId: string) {
    const [row] = (await this.dataSource.query(`SELECT * FROM vendor_storefronts WHERE "vendorId" = $1`, [
      vendorId,
    ])) as Record<string, unknown>[];
    return { ...DEFAULTS, ...row };
  }

  /** Everything a shop page needs, in one request (cached at the edge for a minute). */
  async publicStore(slug: string) {
    const [v] = (await this.dataSource.query(
      `SELECT id, "storeName", slug, description, "logoUrl", "bannerUrl", "createdAt", "holidayUntil", "holidayMessage",
              address->>'city' AS city, address->>'state' AS state, "localDeliveryEnabled", "kycStatus"
         FROM vendors WHERE slug = $1 AND status = 'approved'`,
      [slug.toLowerCase()],
    )) as Record<string, unknown>[];
    if (!v) throw new NotFoundException('Store not found');
    const vendorId = v.id as string;
    const [design, banners, offers, stats, categories, reviews] = await Promise.all([
      this.design(vendorId),
      this.dataSource.query(
        `SELECT id, "imageUrl", "mobileImageUrl", title, subtitle, "ctaLabel", link FROM vendor_banners b WHERE b."vendorId" = $1 AND ${ACTIVE_BANNER} ORDER BY position, "createdAt" LIMIT ${MAX_BANNERS}`,
        [vendorId],
      ),
      this.dataSource.query(
        `SELECT code, description, type, value::numeric AS value, "minOrderAmount", "maxDiscountAmount", "endsAt" FROM coupons c
          WHERE c."vendorId" = $1 AND c."isActive" AND c."isPublic" AND (c."startsAt" IS NULL OR c."startsAt" <= now()) AND (c."endsAt" IS NULL OR c."endsAt" >= now())
            AND (c."usageLimit" IS NULL OR c."usedCount" < c."usageLimit") ORDER BY c.value DESC LIMIT 6`,
        [vendorId],
      ),
      this.dataSource.query(
        `SELECT (SELECT COUNT(*)::int FROM products WHERE "vendorId" = $1 AND status = 'active') AS products,
                (SELECT COALESCE(SUM("ratingCount"), 0)::int FROM products WHERE "vendorId" = $1 AND status = 'active') AS reviews,
                (SELECT ROUND(SUM("ratingAvg" * "ratingCount") / NULLIF(SUM("ratingCount"), 0), 1) FROM products WHERE "vendorId" = $1 AND status = 'active') AS rating,
                (SELECT COUNT(*)::int FROM store_follows WHERE "vendorId" = $1) AS followers,
                (SELECT COALESCE(SUM("soldCount"), 0)::int FROM products WHERE "vendorId" = $1) AS sold,
                (SELECT COUNT(*)::int FROM products p WHERE p."vendorId" = $1 AND p.status = 'active'
                   AND EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv."compareAtPrice" > pv.price)) AS "onSale"`,
        [vendorId],
      ),
      this.dataSource.query(SHOP_CATEGORIES, [vendorId]),
      this.dataSource.query(
        `SELECT r.id, r."userName", r.rating, r.title, r.comment, r."createdAt", r."isVerifiedPurchase", p.name AS "productName", p.id AS "productId", p.slug AS "productSlug"
           FROM reviews r JOIN products p ON p.id = r."productId"
          WHERE r."vendorId" = $1 AND r.status = 'published' AND p.status = 'active' ORDER BY r."createdAt" DESC LIMIT 6`,
        [vendorId],
      ),
    ]);
    const featured = design.featuredProductIds.length
      ? (
          (await this.dataSource.query(
            `SELECT id FROM products WHERE id = ANY($1) AND "vendorId" = $2 AND status = 'active'`,
            [design.featuredProductIds, vendorId],
          )) as { id: string }[]
        ).map((r) => r.id)
      : [];
    const s = (stats as Record<string, string | null>[])[0] ?? {};
    const holiday = v.holidayUntil && new Date(v.holidayUntil as string) > new Date();
    return {
      store: { ...v, kycVerified: v.kycStatus === 'verified', kycStatus: undefined, onHoliday: Boolean(holiday) },
      design: {
        ...design,
        featuredProductIds: design.featuredProductIds.filter((id: string) => featured.includes(id)),
        vendorId: undefined,
        updatedAt: undefined,
      },
      banners,
      offers: (offers as Record<string, unknown>[]).map((o) => ({ ...o, value: Number(o.value) })),
      stats: {
        products: Number(s.products ?? 0),
        reviews: Number(s.reviews ?? 0),
        rating: s.rating === null || s.rating === undefined ? null : Number(s.rating),
        followers: Number(s.followers ?? 0),
        sold: Number(s.sold ?? 0),
        onSale: Number(s.onSale ?? 0),
      },
      // Up to 12 for "Shop by category"; the menu is the seller's choice (still selling there) or the biggest 6.
      categories: (categories as ShopCategory[]).slice(0, 12),
      menu: shopMenu(categories as ShopCategory[], design.menuCategoryIds as string[]),
      reviews,
    };
  }

  /** Store directory for the "All stores" page. */
  async directory(q: StoreDirectoryQueryDto) {
    const order =
      q.sort === 'rating'
        ? 'rating DESC NULLS LAST'
        : q.sort === 'newest'
          ? 'v."approvedAt" DESC NULLS LAST'
          : q.sort === 'name'
            ? 'v."storeName"'
            : 'sold DESC';
    const where = [`v.status = 'approved'`];
    const params: unknown[] = [];
    if (q.search) {
      params.push(`%${q.search}%`);
      where.push(`(v."storeName" ILIKE $1 OR v.description ILIKE $1)`);
    }
    const rows = (await this.dataSource.query(
      `SELECT v.id, v."storeName", v.slug, v.description, v."logoUrl", v."bannerUrl", v.address->>'city' AS city, v."isFeatured",
              COALESCE(sf."themeColor", '#FF7900') AS "themeColor", sf.tagline,
              (SELECT COUNT(*)::int FROM products p WHERE p."vendorId" = v.id AND p.status = 'active') AS products,
              (SELECT COALESCE(SUM(p."soldCount"), 0)::int FROM products p WHERE p."vendorId" = v.id) AS sold,
              (SELECT ROUND(SUM(p."ratingAvg" * p."ratingCount") / NULLIF(SUM(p."ratingCount"), 0), 1) FROM products p WHERE p."vendorId" = v.id AND p.status = 'active') AS rating,
              (SELECT COUNT(*)::int FROM store_follows f WHERE f."vendorId" = v.id) AS followers,
              COUNT(*) OVER()::int AS total
         FROM vendors v LEFT JOIN vendor_storefronts sf ON sf."vendorId" = v.id
        WHERE ${where.join(' AND ')}
        ORDER BY v."isFeatured" DESC, ${order} LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    )) as Record<string, unknown>[];
    return paginate(
      rows.map(({ total: _t, ...r }) => ({ ...r, rating: r.rating === null ? null : Number(r.rating) })),
      Number(rows[0]?.total ?? 0),
      q,
    );
  }

  // ---------- following ----------

  async follow(userId: string, slug: string, on: boolean) {
    const [v] = (await this.dataSource.query(`SELECT id FROM vendors WHERE slug = $1 AND status = 'approved'`, [
      slug.toLowerCase(),
    ])) as { id: string }[];
    if (!v) throw new NotFoundException('Store not found');
    if (on)
      await this.dataSource.query(
        `INSERT INTO store_follows ("userId", "vendorId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [userId, v.id],
      );
    else
      await this.dataSource.query(`DELETE FROM store_follows WHERE "userId" = $1 AND "vendorId" = $2`, [userId, v.id]);
    const [{ n }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS n FROM store_follows WHERE "vendorId" = $1`, [
      v.id,
    ])) as { n: number }[];
    return { following: on, followers: n };
  }

  async isFollowing(userId: string, slug: string) {
    const [r] = (await this.dataSource.query(
      `SELECT 1 FROM store_follows f JOIN vendors v ON v.id = f."vendorId" WHERE f."userId" = $1 AND v.slug = $2`,
      [userId, slug.toLowerCase()],
    )) as unknown[];
    return { following: Boolean(r) };
  }

  followedStores(userId: string) {
    return this.dataSource.query(
      `SELECT v.id, v."storeName", v.slug, v."logoUrl", COALESCE(sf."themeColor", '#FF7900') AS "themeColor", f."createdAt" AS "followedAt",
              (SELECT COUNT(*)::int FROM products p WHERE p."vendorId" = v.id AND p.status = 'active' AND p."createdAt" > f."createdAt") AS "newProducts"
         FROM store_follows f JOIN vendors v ON v.id = f."vendorId" LEFT JOIN vendor_storefronts sf ON sf."vendorId" = v.id
        WHERE f."userId" = $1 AND v.status = 'approved' ORDER BY f."createdAt" DESC`,
      [userId],
    );
  }

  // ---------- seller editing ----------

  async mine(vendorId: string) {
    const [design, banners, categories] = await Promise.all([
      this.design(vendorId),
      this.dataSource.query(`SELECT * FROM vendor_banners WHERE "vendorId" = $1 ORDER BY position, "createdAt"`, [
        vendorId,
      ]),
      this.dataSource.query(SHOP_CATEGORIES, [vendorId]),
    ]);
    return { design, banners, categories: categories as ShopCategory[] };
  }

  async saveDesign(vendorId: string, dto: StorefrontDto) {
    if (dto.featuredProductIds?.length) {
      const [{ n }] = (await this.dataSource.query(
        `SELECT COUNT(*)::int AS n FROM products WHERE id = ANY($1) AND "vendorId" = $2`,
        [dto.featuredProductIds, vendorId],
      )) as {
        n: number;
      }[];
      if (n !== new Set(dto.featuredProductIds).size)
        throw new BadRequestException('Featured products must be your own products');
    }
    if (dto.menuCategoryIds?.length) {
      const own = new Set(((await this.dataSource.query(SHOP_CATEGORIES, [vendorId])) as ShopCategory[]).map((c) => c.id));
      if (dto.menuCategoryIds.some((id) => !own.has(id)))
        throw new BadRequestException('Menu categories must be ones where your shop has live products');
      dto.menuCategoryIds = [...new Set(dto.menuCategoryIds)];
    }
    const clean = (html?: string) => (html === undefined ? undefined : sanitizeHtml(html, SANITIZE));
    const values: Record<string, unknown> = {
      ...dto,
      about: clean(dto.about),
      shippingPolicy: clean(dto.shippingPolicy),
      returnPolicy: clean(dto.returnPolicy),
      sections: dto.sections ? JSON.stringify([...new Set(dto.sections)]) : undefined,
      social: dto.social ? JSON.stringify(dto.social) : undefined,
    };
    const entries = Object.entries(values).filter(([, v]) => v !== undefined);
    if (entries.length) {
      const cols = entries.map(([k]) => `"${k}"`);
      await this.dataSource.query(
        `INSERT INTO vendor_storefronts ("vendorId", ${cols.join(', ')}) VALUES ($1, ${entries.map((_, i) => `$${i + 2}`).join(', ')})
         ON CONFLICT ("vendorId") DO UPDATE SET ${cols.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, "updatedAt" = now()`,
        [vendorId, ...entries.map(([, v]) => v)],
      );
    }
    return this.mine(vendorId);
  }

  async addBanner(vendorId: string, dto: StoreBannerDto) {
    this.storage.assertOwnUrls([dto.imageUrl, dto.mobileImageUrl]);
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM vendor_banners WHERE "vendorId" = $1`,
      [vendorId],
    )) as { n: number }[];
    if (n >= MAX_BANNERS) throw new BadRequestException(`A shop can have at most ${MAX_BANNERS} banners`);
    this.checkDates(dto);
    const entries = Object.entries(dto).filter(([, v]) => v !== undefined);
    const [row] = (await this.dataSource.query(
      `INSERT INTO vendor_banners ("vendorId", ${entries.map(([k]) => `"${k}"`).join(', ')}) VALUES ($1, ${entries.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
      [vendorId, ...entries.map(([, v]) => v)],
    )) as { id: string }[];
    return row;
  }

  async updateBanner(vendorId: string, id: string, dto: UpdateStoreBannerDto) {
    this.storage.assertOwnUrls([dto.imageUrl, dto.mobileImageUrl]);
    this.checkDates(dto);
    // null clears an optional field (dates, texts, link, phone image); these columns can't be empty.
    for (const k of ['imageUrl', 'position', 'isActive'] as const)
      if ((dto as Record<string, unknown>)[k] === null) throw new BadRequestException(`${k} can't be empty`);
    const entries = Object.entries(dto).filter(([, v]) => v !== undefined);
    if (!entries.length) return { id };
    const res = (await this.dataSource.query(
      `UPDATE vendor_banners SET ${entries.map(([k], i) => `"${k}" = $${i + 3}`).join(', ')} WHERE id = $1 AND "vendorId" = $2 RETURNING id`,
      [id, vendorId, ...entries.map(([, v]) => v)],
    )) as [unknown[], number];
    if (!res[1]) throw new NotFoundException('Banner not found');
    return { id };
  }

  async removeBanner(vendorId: string, id: string) {
    const res = (await this.dataSource.query(
      `DELETE FROM vendor_banners WHERE id = $1 AND "vendorId" = $2 RETURNING "imageUrl", "mobileImageUrl"`,
      [id, vendorId],
    )) as [{ imageUrl: string; mobileImageUrl: string | null }[], number];
    if (!res[1]) throw new NotFoundException('Banner not found');
  }

  private checkDates(dto: { startsAt?: string; endsAt?: string }) {
    if (dto.startsAt && dto.endsAt && new Date(dto.startsAt) >= new Date(dto.endsAt))
      throw new BadRequestException('The banner must start before it ends');
  }

  // ---------- staff ----------

  adminBanners(vendorId: string) {
    return this.dataSource.query(`SELECT * FROM vendor_banners WHERE "vendorId" = $1 ORDER BY position, "createdAt"`, [
      vendorId,
    ]);
  }

  async hideBanner(id: string, dto: HideBannerDto, actor: AuthUser) {
    const res = (await this.dataSource.query(
      `UPDATE vendor_banners SET "hiddenByAdmin" = $2, "hiddenReason" = $3 WHERE id = $1 RETURNING "vendorId"`,
      [id, dto.hidden, dto.hidden ? (dto.reason ?? null) : null],
    )) as [{ vendorId: string }[], number];
    if (!res[1]) throw new NotFoundException('Banner not found');
    this.audit.record({
      action: dto.hidden ? 'store.banner_hidden' : 'store.banner_shown',
      entityType: 'vendor_banner',
      entityId: id,
      metadata: { by: actor.id, reason: dto.reason },
    });
    return { id, hidden: dto.hidden };
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('stores')
@Controller()
export class StorefrontController {
  constructor(private readonly stores: StorefrontService) {}

  @Public()
  @EdgeCache(60, 300)
  @Get('stores-directory')
  directory(@Query() q: StoreDirectoryQueryDto) {
    return this.stores.directory(q);
  }

  @Public()
  @EdgeCache(60, 300)
  @Get('stores/:slug/page')
  page(@Param('slug') slug: string) {
    if (!/^[a-z0-9-]{1,80}$/i.test(slug)) throw new NotFoundException('Store not found');
    return this.stores.publicStore(slug);
  }

  @Get('stores/:slug/follow')
  following(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.stores.isFollowing(user.id, slug);
  }

  @HttpCode(HttpStatus.OK)
  @Post('stores/:slug/follow')
  follow(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.stores.follow(user.id, slug, true);
  }

  @HttpCode(HttpStatus.OK)
  @Delete('stores/:slug/follow')
  unfollow(@CurrentUser() user: AuthUser, @Param('slug') slug: string) {
    return this.stores.follow(user.id, slug, false);
  }

  @Get('me/following')
  followed(@CurrentUser() user: AuthUser) {
    return this.stores.followedStores(user.id);
  }

  // ----- seller -----
  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Get('vendor/storefront')
  mine(@CurrentVendor() vendor: VendorContext) {
    return this.stores.mine(vendor.id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Put('vendor/storefront')
  save(@CurrentVendor() vendor: VendorContext, @Body() dto: StorefrontDto) {
    return this.stores.saveDesign(vendor.id, dto);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Post('vendor/storefront/banners')
  addBanner(@CurrentVendor() vendor: VendorContext, @Body() dto: StoreBannerDto) {
    return this.stores.addBanner(vendor.id, dto);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Patch('vendor/storefront/banners/:id')
  updateBanner(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', uuid) id: string,
    @Body() dto: UpdateStoreBannerDto,
  ) {
    return this.stores.updateBanner(vendor.id, id, dto);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('vendor/storefront/banners/:id')
  removeBanner(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string) {
    return this.stores.removeBanner(vendor.id, id);
  }

  // ----- staff -----
  @Roles(...STAFF_ROLES)
  @Can('vendors.view', 'content.moderate')
  @Get('admin/vendors/:id/storefront/banners')
  adminBanners(@Param('id', uuid) id: string) {
    return this.stores.adminBanners(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate', 'vendors.manage')
  @Patch('admin/storefront/banners/:id')
  hide(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: HideBannerDto) {
    return this.stores.hideBanner(id, dto, user);
  }
}

@Module({ controllers: [StorefrontController], providers: [StorefrontService, ApprovedVendorGuard] })
export class StorefrontModule {}

import { BadRequestException, Body, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiProperty, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsUUID } from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { Can, CurrentUser, Public, Roles } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { EdgeCache } from '../infra/cache-control.js';

// ---------- ranking (pure, unit-tested) ----------

export type SellerOffer = {
  productId: string;
  slug: string;
  vendorId: string;
  storeName: string;
  storeSlug: string;
  price: number;
  compareAtPrice: number | null;
  inStock: boolean;
  sellerRating: number;
  sellerReviews: number;
  verified: boolean;
  localDelivery: boolean;
  onHoliday: boolean;
};

/**
 * Best offer first: can be bought now, then lowest price, then the better-rated seller. Ratings with
 * fewer than 5 reviews count as neutral (3.5) so one 5-star review can't beat an established seller.
 */
export function rankOffers<T extends SellerOffer>(offers: T[]): (T & { rank: number; bestPrice: boolean })[] {
  const rating = (o: SellerOffer) => (o.sellerReviews >= 5 ? o.sellerRating : 3.5);
  const buyable = (o: SellerOffer) => o.inStock && !o.onHoliday;
  const sorted = [...offers].sort(
    (a, b) =>
      Number(buyable(b)) - Number(buyable(a)) ||
      a.price - b.price ||
      rating(b) - rating(a) ||
      Number(b.verified) - Number(a.verified) ||
      a.storeName.localeCompare(b.storeName),
  );
  const cheapest = Math.min(...sorted.filter(buyable).map((o) => o.price));
  return sorted.map((o, i) => ({ ...o, rank: i + 1, bestPrice: buyable(o) && o.price === cheapest }));
}

// ---------- service ----------

type Member = { id: string; vendorId: string; groupId: string | null; status: string; name: string };

/**
 * Groups listings from different sellers that are the same item (staff confirm; duplicate detection
 * suggests). A seller has at most one listing per group: two would be the seller listing it twice.
 */
@Injectable()
export class ProductGroupsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  private async lock(m: EntityManager, ids: string[]): Promise<Member[]> {
    return (await m.query(
      `SELECT id, "vendorId", "groupId", status, name FROM products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`,
      [ids],
    )) as Member[];
  }

  async link(actor: AuthUser, productId: string, otherId: string) {
    if (productId === otherId) throw new BadRequestException('Choose a different listing');
    const groupId = await this.dataSource.transaction(async (m) => {
      const rows = await this.lock(m, [productId, otherId]);
      const a = rows.find((r) => r.id === productId);
      const b = rows.find((r) => r.id === otherId);
      if (!a || !b) throw new NotFoundException('Product not found');
      if (a.status === 'archived' || b.status === 'archived') throw new BadRequestException('Archived listings cannot be grouped');
      if (a.groupId && a.groupId === b.groupId) return a.groupId;

      // Members of both sides after the link (a group may already hold several sellers).
      const groups = [a.groupId, b.groupId].filter((g): g is string => Boolean(g));
      const existing = groups.length
        ? ((await m.query(`SELECT id, "vendorId", "groupId" FROM products WHERE "groupId" = ANY($1::uuid[]) FOR UPDATE`, [groups])) as Member[])
        : [];
      const members = new Map<string, Member>([...existing, a, b].map((x) => [x.id, x]));
      const sellers = new Set<string>();
      for (const x of members.values()) {
        if (sellers.has(x.vendorId))
          throw new BadRequestException('One seller would have two listings of this item. Reject or archive the duplicate listing instead.');
        sellers.add(x.vendorId);
      }
      const target =
        groups[0] ??
        ((await m.query(`INSERT INTO product_groups ("createdById") VALUES ($1) RETURNING id`, [actor.id])) as { id: string }[])[0]!.id;
      await m.query(`UPDATE products SET "groupId" = $1 WHERE id = ANY($2::uuid[])`, [target, [...members.keys()]]);
      for (const g of groups) if (g !== target) await m.query(`DELETE FROM product_groups WHERE id = $1`, [g]);
      return target;
    });
    this.audit.record({ action: 'catalog.products_grouped', entityType: 'product', entityId: productId, metadata: { by: actor.id, otherId, groupId } });
    return this.members(productId);
  }

  async unlink(actor: AuthUser, productId: string) {
    await this.dataSource.transaction(async (m) => {
      const [p] = await this.lock(m, [productId]);
      if (!p) throw new NotFoundException('Product not found');
      if (!p.groupId) return;
      await m.query(`UPDATE products SET "groupId" = NULL WHERE id = $1`, [p.id]);
      // A group of one is no group.
      const left = (await m.query(`SELECT id FROM products WHERE "groupId" = $1 FOR UPDATE`, [p.groupId])) as { id: string }[];
      if (left.length < 2) {
        await m.query(`UPDATE products SET "groupId" = NULL WHERE "groupId" = $1`, [p.groupId]);
        await m.query(`DELETE FROM product_groups WHERE id = $1`, [p.groupId]);
      }
      this.audit.record({ action: 'catalog.product_ungrouped', entityType: 'product', entityId: p.id, metadata: { by: actor.id, groupId: p.groupId } });
    });
    return this.members(productId);
  }

  /** Staff view: every listing in the product's group, any status. */
  async members(productId: string) {
    const rows = (await this.dataSource.query(
      `SELECT p.id, p.name, p.slug, p.status, p."minPrice"::bigint AS "minPrice", v."storeName", p."groupId"
       FROM products p JOIN vendors v ON v.id = p."vendorId"
       WHERE p."groupId" = (SELECT "groupId" FROM products WHERE id = $1) ORDER BY p."minPrice"`,
      [productId],
    )) as Record<string, unknown>[];
    return { members: rows.map((r) => ({ ...r, minPrice: Number(r.minPrice) })) };
  }

  /** Storefront: every seller of this item (visible listings only), best offer first. */
  async sellers(idOrSlug: string) {
    const isId = /^[0-9a-f-]{36}$/i.test(idOrSlug);
    const rows = (await this.dataSource.query(
      `WITH me AS (SELECT "groupId" FROM products WHERE ${isId ? 'id = $1::uuid' : 'slug = lower($1)'} AND status = 'active')
       SELECT p.id AS "productId", p.slug, v.id AS "vendorId", v."storeName", v.slug AS "storeSlug",
              COALESCE(pv.price, p."minPrice")::bigint AS price, pv."compareAtPrice"::bigint AS "compareAtPrice",
              COALESCE(pv.stock, 0) > 0 AS "inStock",
              COALESCE(r.rating, 0)::float AS "sellerRating", COALESCE(r.reviews, 0)::int AS "sellerReviews",
              v."kycStatus" = 'verified' AS verified, p."deliveryType" = 'local' AS "localDelivery",
              COALESCE(v."holidayUntil" > now(), false) AS "onHoliday"
       FROM me JOIN products p ON p."groupId" = me."groupId"
       JOIN vendors v ON v.id = p."vendorId" AND v.status = 'approved'
       LEFT JOIN LATERAL (
         SELECT price, "compareAtPrice", stock FROM product_variants
         WHERE "productId" = p.id AND "isActive" ORDER BY (stock > 0) DESC, price ASC LIMIT 1
       ) pv ON true
       LEFT JOIN LATERAL (
         SELECT SUM(x."ratingAvg" * x."ratingCount") / NULLIF(SUM(x."ratingCount"), 0) AS rating, SUM(x."ratingCount") AS reviews
         FROM products x WHERE x."vendorId" = v.id AND x.status = 'active'
       ) r ON true
       WHERE me."groupId" IS NOT NULL AND p.status = 'active'
       LIMIT 50`,
      [idOrSlug.slice(0, 120)],
    )) as (Omit<SellerOffer, 'price' | 'compareAtPrice'> & { price: string; compareAtPrice: string | null })[];
    const offers = rows.map((r) => ({ ...r, price: Number(r.price), compareAtPrice: r.compareAtPrice === null ? null : Number(r.compareAtPrice) }));
    return { sellers: rankOffers(offers) };
  }
}

// ---------- API ----------

class LinkDto {
  @ApiProperty({ description: 'Another listing of the same item' }) @IsUUID() productId: string;
}

@ApiTags('catalog')
@Controller()
export class ProductGroupsController {
  constructor(private readonly groups: ProductGroupsService) {}

  @Public()
  @EdgeCache(60)
  @Get('products/:idOrSlug/sellers')
  sellers(@Param('idOrSlug') idOrSlug: string) {
    return this.groups.sellers(idOrSlug);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.view')
  @Get('admin/products/:id/group')
  members(@Param('id', ParseUUIDPipe) id: string) {
    return this.groups.members(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.moderate')
  @Post('admin/products/:id/group')
  link(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: LinkDto) {
    return this.groups.link(user, id, dto.productId);
  }

  @Roles(...STAFF_ROLES)
  @Can('products.moderate')
  @Post('admin/products/:id/ungroup')
  unlink(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.groups.unlink(user, id);
  }
}

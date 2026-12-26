import { BadRequestException, Controller, Get, Injectable, Module, Query, UseGuards } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { IsDateString, IsInt, IsOptional, IsUUID, Max, Min } from 'class-validator';
import { DataSource } from 'typeorm';
import { CurrentVendor, Roles, Can } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { LOW_STOCK } from '../catalog/products.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

/** Sales that count: paid/placed packages that were not cancelled. */
const COUNTED = `vo.status NOT IN ('awaiting_payment', 'cancelled')`;
const IST = `AT TIME ZONE 'Asia/Kolkata'`;

export interface Period {
  revenue: number;
  orders: number;
  units: number;
  averageOrder: number;
  cancelled: number;
  returnedUnits: number;
  deliveredUnits: number;
  returnRate: number;
  newReviews: number;
  averageRating: number | null;
}

class AnalyticsQueryDto {
  @ApiPropertyOptional({ default: 30 }) @IsOptional() @Type(() => Number) @IsInt() @Min(7) @Max(365) days: number = 30;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}
class ReportQueryDto {
  @ApiProperty({ example: '2026-11-01' }) @IsDateString() from: string;
  @ApiProperty({ example: '2026-12-01' }) @IsDateString() to: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}

/** Sales analytics for a seller (vendorId) or the whole marketplace. Read-only SQL over orders, returns and reviews. */
@Injectable()
export class AnalyticsService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  private q<T>(sql: string, params: unknown[]) {
    return this.dataSource.query(sql, params) as Promise<T[]>;
  }

  /** Headline numbers for [from, to). */
  async period(from: Date, to: Date, vendorId?: string): Promise<Period> {
    const v = vendorId ?? null;
    const [sales] = await this.q<Record<string, string>>(
      `SELECT COALESCE(SUM(vo.total - vo."cancelledAmount") FILTER (WHERE ${COUNTED}), 0)::bigint AS revenue,
              COUNT(*) FILTER (WHERE ${COUNTED})::int AS orders,
              COUNT(*) FILTER (WHERE vo.status = 'cancelled')::int AS cancelled,
              COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN vendor_orders x ON x.id = oi."vendorOrderId"
                         WHERE x."createdAt" >= $1 AND x."createdAt" < $2 AND ($3::uuid IS NULL OR x."vendorId" = $3)
                           AND x.status NOT IN ('awaiting_payment', 'cancelled')), 0)::int AS units,
              COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN vendor_orders x ON x.id = oi."vendorOrderId"
                         WHERE x."deliveredAt" >= $1 AND x."deliveredAt" < $2 AND ($3::uuid IS NULL OR x."vendorId" = $3)), 0)::int AS "deliveredUnits"
         FROM vendor_orders vo WHERE vo."createdAt" >= $1 AND vo."createdAt" < $2 AND ($3::uuid IS NULL OR vo."vendorId" = $3)`,
      [from, to, v],
    );
    const [returns] = await this.q<{ units: string }>(
      `SELECT COALESCE(SUM((item->>'quantity')::int), 0)::int AS units
         FROM return_requests r, jsonb_array_elements(r.items) item
        WHERE r.status IN ('approved', 'received') AND r."createdAt" >= $1 AND r."createdAt" < $2 AND ($3::uuid IS NULL OR r."vendorId" = $3)`,
      [from, to, v],
    );
    const [reviews] = await this.q<{ count: string; avg: string | null }>(
      `SELECT COUNT(*)::int AS count, ROUND(AVG(rv.rating)::numeric, 2) AS avg
         FROM reviews rv JOIN products p ON p.id = rv."productId"
        WHERE rv.status = 'published' AND rv."createdAt" >= $1 AND rv."createdAt" < $2 AND ($3::uuid IS NULL OR p."vendorId" = $3)`,
      [from, to, v],
    );
    const revenue = Number(sales?.revenue ?? 0);
    const orders = Number(sales?.orders ?? 0);
    const deliveredUnits = Number(sales?.deliveredUnits ?? 0);
    const returnedUnits = Number(returns?.units ?? 0);
    return {
      revenue,
      orders,
      units: Number(sales?.units ?? 0),
      averageOrder: orders ? Math.round(revenue / orders) : 0,
      cancelled: Number(sales?.cancelled ?? 0),
      returnedUnits,
      deliveredUnits,
      returnRate: deliveredUnits ? Math.round((returnedUnits / deliveredUnits) * 1000) / 10 : 0,
      newReviews: Number(reviews?.count ?? 0),
      averageRating: reviews?.avg ? Number(reviews.avg) : null,
    };
  }

  async overview(days: number, vendorId?: string) {
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    const prevFrom = new Date(from.getTime() - days * 86_400_000);
    const v = vendorId ?? null;
    const [current, previous, daily, topProducts, returnReasons, lowStock, topVendors, topCategories] =
      await Promise.all([
        this.period(from, to, vendorId),
        this.period(prevFrom, from, vendorId),
        this.q<{ day: string; revenue: string; orders: number }>(
          `SELECT to_char(date_trunc('day', vo."createdAt" ${IST}), 'YYYY-MM-DD') AS day,
                COALESCE(SUM(vo.total - vo."cancelledAmount"), 0)::bigint AS revenue, COUNT(*)::int AS orders
           FROM vendor_orders vo WHERE ${COUNTED} AND vo."createdAt" >= $1 AND ($2::uuid IS NULL OR vo."vendorId" = $2)
          GROUP BY 1 ORDER BY 1`,
          [from, v],
        ),
        this.q<{ productId: string; name: string; units: number; revenue: string }>(
          `SELECT oi."productId", MIN(oi."productName") AS name, SUM(oi.quantity)::int AS units, SUM(oi."lineTotal")::bigint AS revenue
           FROM order_items oi JOIN vendor_orders vo ON vo.id = oi."vendorOrderId"
          WHERE ${COUNTED} AND vo."createdAt" >= $1 AND ($2::uuid IS NULL OR vo."vendorId" = $2)
          GROUP BY oi."productId" ORDER BY units DESC LIMIT 10`,
          [from, v],
        ),
        this.q<{ reason: string; count: number }>(
          `SELECT reason, COUNT(*)::int AS count FROM return_requests
          WHERE "createdAt" >= $1 AND status <> 'cancelled' AND ($2::uuid IS NULL OR "vendorId" = $2) GROUP BY reason ORDER BY count DESC`,
          [from, v],
        ),
        vendorId
          ? this.q<{ productId: string; name: string; variant: string; sku: string; stock: number }>(
              `SELECT p.id AS "productId", p.name, pv.title AS variant, pv.sku, pv.stock FROM product_variants pv JOIN products p ON p.id = pv."productId"
              WHERE p."vendorId" = $1 AND p.status = 'active' AND pv."isActive" AND pv.stock <= $2 ORDER BY pv.stock, p.name LIMIT 15`,
              [vendorId, LOW_STOCK],
            )
          : Promise.resolve([]),
        vendorId
          ? Promise.resolve([])
          : this.q<{ vendorId: string; storeName: string; revenue: string; orders: number }>(
              `SELECT v.id AS "vendorId", v."storeName", SUM(vo.total - vo."cancelledAmount")::bigint AS revenue, COUNT(*)::int AS orders
               FROM vendor_orders vo JOIN vendors v ON v.id = vo."vendorId"
              WHERE ${COUNTED} AND vo."createdAt" >= $1 GROUP BY v.id ORDER BY revenue DESC LIMIT 10`,
              [from],
            ),
        this.q<{ categoryId: string; name: string; revenue: string; units: number }>(
          `SELECT c.id AS "categoryId", c.name, SUM(oi."lineTotal")::bigint AS revenue, SUM(oi.quantity)::int AS units
           FROM order_items oi JOIN vendor_orders vo ON vo.id = oi."vendorOrderId"
           JOIN products p ON p.id = oi."productId" JOIN categories c ON c.id = p."categoryId"
          WHERE ${COUNTED} AND vo."createdAt" >= $1 AND ($2::uuid IS NULL OR vo."vendorId" = $2)
          GROUP BY c.id ORDER BY revenue DESC LIMIT 8`,
          [from, v],
        ),
      ]);
    const num = <T extends Record<string, unknown>>(rows: T[], keys: (keyof T)[]) =>
      rows.map((r) => ({ ...r, ...Object.fromEntries(keys.map((k) => [k, Number(r[k])])) }));
    return {
      days,
      current,
      previous,
      daily: num(daily, ['revenue']),
      topProducts: num(topProducts, ['revenue']),
      topCategories: num(topCategories, ['revenue']),
      topVendors: num(topVendors, ['revenue']),
      returnReasons,
      lowStock,
    };
  }

  /** Line-level sales report for a period (CSV in the browser). Capped at 20,000 lines. */
  async salesReport(fromIso: string, toIso: string, vendorId?: string) {
    const from = new Date(fromIso);
    const to = new Date(toIso);
    if (!(to > from) || to.getTime() - from.getTime() > 370 * 86_400_000)
      throw new BadRequestException('Choose a period of up to a year');
    return this.q<Record<string, unknown>>(
      `SELECT to_char(vo."createdAt" ${IST}, 'YYYY-MM-DD') AS date, vo."vendorOrderNumber" AS "order", v."storeName" AS seller,
              oi."productName" AS product, oi."variantTitle" AS variant, oi."variantSku" AS sku, oi.quantity,
              oi."unitPrice" AS "unitPrice", oi."discountAmount" AS discount, oi."taxAmount" AS tax, oi."lineTotal" AS total,
              vo.status, o."paymentMethod" AS payment, o."shippingAddress"->>'state' AS "shipState"
         FROM order_items oi JOIN vendor_orders vo ON vo.id = oi."vendorOrderId" JOIN orders o ON o.id = vo."orderId"
         JOIN vendors v ON v.id = vo."vendorId"
        WHERE vo."createdAt" >= $1 AND vo."createdAt" < $2 AND vo.status <> 'awaiting_payment' AND ($3::uuid IS NULL OR vo."vendorId" = $3)
        ORDER BY vo."createdAt" LIMIT 20000`,
      [from, to, vendorId ?? null],
    );
  }
}

@ApiTags('analytics')
@Controller()
export class AnalyticsController {
  constructor(private readonly analytics: AnalyticsService) {}

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.analytics')
  @Get('vendor/analytics')
  vendor(@CurrentVendor() vendor: VendorContext, @Query() q: AnalyticsQueryDto) {
    return this.analytics.overview(q.days, vendor.id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.analytics')
  @Get('vendor/analytics/sales-report')
  vendorReport(@CurrentVendor() vendor: VendorContext, @Query() q: ReportQueryDto) {
    return this.analytics.salesReport(q.from, q.to, vendor.id);
  }

  @Roles(...STAFF_ROLES)
  @Can('analytics.view')
  @Get('admin/analytics')
  admin(@Query() q: AnalyticsQueryDto) {
    return this.analytics.overview(q.days, q.vendorId);
  }

  @Roles(...STAFF_ROLES)
  @Can('analytics.view')
  @Get('admin/analytics/sales-report')
  adminReport(@Query() q: ReportQueryDto) {
    return this.analytics.salesReport(q.from, q.to, q.vendorId);
  }
}

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService, ApprovedVendorGuard],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}

import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, In } from 'typeorm';
import {
  ModerationStatus,
  OrderStatus,
  ProductStatus,
  Role,
  VendorOrderStatus,
  VendorStatus,
} from '../../common/enums.js';
import { ProductsService } from '../catalog/products.service.js';
import { Product } from '../catalog/entities/product.entity.js';
import { Order } from '../orders/entities/order.entity.js';
import { VendorOrder } from '../orders/entities/vendor-order.entity.js';
import { LedgerService } from '../finance/ledger.service.js';
import { BlogComment, Enquiry } from '../content/content.entities.js';
import { User } from '../users/entities/user.entity.js';
import { Vendor } from '../vendors/vendor.entity.js';

/** Orders that count as real sales (paid or COD-placed, not cancelled/abandoned). */
const SALE_STATUSES = [OrderStatus.PLACED, OrderStatus.IN_PROGRESS, OrderStatus.COMPLETED];
const VENDOR_SALE_STATUSES = [
  VendorOrderStatus.PENDING,
  VendorOrderStatus.CONFIRMED,
  VendorOrderStatus.PROCESSING,
  VendorOrderStatus.SHIPPED,
  VendorOrderStatus.OUT_FOR_DELIVERY,
  VendorOrderStatus.DELIVERED,
];

/** How long dashboard numbers may be reused. Short enough that actions feel live. */
const DASHBOARD_CACHE_MS = 15_000;

@Injectable()
export class DashboardService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly productsService: ProductsService,
    private readonly ledger: LedgerService,
  ) {}

  /**
   * Dashboards are read far more than the data changes, and several panel widgets ask for the
   * same numbers at once. A short per-process cache (with in-flight sharing) keeps a page load to
   * one set of queries instead of one per widget/tab. Failures are never cached.
   */
  private readonly cache = new Map<string, { expires: number; value: Promise<unknown> }>();

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && hit.expires > now) return hit.value as Promise<T>;
    if (this.cache.size > 500) this.cache.clear();
    const value = load();
    this.cache.set(key, { expires: now + DASHBOARD_CACHE_MS, value });
    value.catch(() => this.cache.delete(key));
    return value;
  }

  /**
   * The five headline counts in one round trip. They used to be five parallel queries, which
   * (with the other dashboard queries) asked for 9 pooled connections per page load.
   */
  private async adminCounts(since: Date) {
    const ds = this.dataSource;
    const table = (entity: Function) => ds.getMetadata(entity).tablePath;
    const col = (entity: Function, prop: string) => {
      const c = ds.getMetadata(entity).findColumnWithPropertyName(prop);
      if (!c) throw new Error(`Unknown column ${entity.name}.${prop}`);
      return `"${c.databaseName}"`;
    };
    const [users, vendors, products, enquiries, comments] = [
      table(User),
      table(Vendor),
      table(Product),
      table(Enquiry),
      table(BlogComment),
    ];
    const [row] = await ds.query<Record<string, string>[]>(
      `SELECT
         (SELECT COUNT(*) FROM ${users} WHERE ${col(User, 'role')} = $1) AS customers,
         (SELECT COUNT(*) FROM ${users} WHERE ${col(User, 'role')} = $1 AND ${col(User, 'createdAt')} >= $2) AS "newCustomers",
         (SELECT COUNT(*) FROM ${vendors} WHERE ${col(Vendor, 'status')} = $3) AS "pendingVendors",
         (SELECT COUNT(*) FROM ${vendors} WHERE ${col(Vendor, 'status')} = $4) AS "activeVendors",
         (SELECT COUNT(*) FROM ${products} WHERE ${col(Product, 'status')} = $5) AS "pendingProducts",
         (SELECT COUNT(*) FROM ${enquiries} WHERE ${col(Enquiry, 'status')} = $6) AS "enquiriesNew",
         (SELECT COUNT(*) FROM ${comments} WHERE ${col(BlogComment, 'status')} = $7) AS "commentsPending"`,
      [
        Role.CUSTOMER,
        since,
        VendorStatus.PENDING,
        VendorStatus.APPROVED,
        ProductStatus.PENDING_REVIEW,
        'new',
        ModerationStatus.PENDING,
      ],
    );
    return {
      customers: Number(row.customers),
      newCustomers: Number(row.newCustomers),
      pendingVendors: Number(row.pendingVendors),
      activeVendors: Number(row.activeVendors),
      pendingProducts: Number(row.pendingProducts),
      enquiriesNew: Number(row.enquiriesNew),
      commentsPending: Number(row.commentsPending),
    };
  }

  admin(days: number) {
    return this.cached(`admin:${days}`, () => this.computeAdmin(days));
  }

  vendor(vendorId: string, days: number) {
    return this.cached(`vendor:${vendorId}:${days}`, () => this.computeVendor(vendorId, days));
  }

  private async computeAdmin(days: number) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const orders = this.dataSource.getRepository(Order);

    const [sales, ordersByStatus, counts, topVendors, recentOrders] = await Promise.all([
      orders
        .createQueryBuilder('o')
        .select('COUNT(*)', 'orders')
        .addSelect('COALESCE(SUM(o.grandTotal), 0)', 'gmv')
        .where('o.status IN (:...statuses)', { statuses: SALE_STATUSES })
        .andWhere('o.placedAt >= :since', { since })
        .getRawOne<{ orders: string; gmv: string }>(),
      orders
        .createQueryBuilder('o')
        .select('o.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .where('o.createdAt >= :since', { since })
        .groupBy('o.status')
        .getRawMany<{ status: string; count: string }>(),
      this.adminCounts(since),
      this.dataSource
        .getRepository(VendorOrder)
        .createQueryBuilder('vo')
        .innerJoin('vo.vendor', 'v')
        .select('v.id', 'vendorId')
        .addSelect('v.storeName', 'storeName')
        .addSelect('SUM(vo.total - vo."cancelledAmount")', 'sales')
        .addSelect('SUM(vo.commissionAmount)', 'commission')
        .where('vo.status IN (:...statuses)', { statuses: VENDOR_SALE_STATUSES })
        .andWhere('vo.createdAt >= :since', { since })
        .groupBy('v.id')
        .addGroupBy('v.storeName')
        .orderBy('sales', 'DESC')
        .limit(5)
        .getRawMany<{ vendorId: string; storeName: string; sales: string; commission: string }>(),
      orders.find({
        order: { createdAt: 'DESC' },
        take: 5,
        select: { id: true, orderNumber: true, status: true, paymentStatus: true, grandTotal: true, createdAt: true },
      }),
    ]);

    const { customers, newCustomers, pendingVendors, activeVendors, pendingProducts, enquiriesNew, commentsPending } =
      counts;

    return {
      periodDays: days,
      orders: Number(sales?.orders ?? 0),
      gmv: Number(sales?.gmv ?? 0),
      ordersByStatus: Object.fromEntries(ordersByStatus.map((r) => [r.status, Number(r.count)])),
      customers,
      newCustomers,
      vendors: { active: activeVendors, pendingApproval: pendingVendors },
      productsPendingReview: pendingProducts,
      // Work queues for the sidebar badges and dashboard tiles, so the panel needs one request, not five.
      queues: { vendorsPending: pendingVendors, productsPending: pendingProducts, enquiriesNew, commentsPending },
      topVendors: topVendors.map((v) => ({ ...v, sales: Number(v.sales), commission: Number(v.commission) })),
      recentOrders,
    };
  }

  private async computeVendor(vendorId: string, days: number) {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const repo = this.dataSource.getRepository(VendorOrder);
    const [sales, byStatus, toFulfil, products, lowStock, earnings] = await Promise.all([
      repo
        .createQueryBuilder('vo')
        .select('COUNT(*)', 'orders')
        .addSelect('COALESCE(SUM(vo.total - vo."cancelledAmount"), 0)', 'sales')
        .addSelect('COALESCE(SUM(vo.vendorEarning), 0)', 'earnings')
        .where('vo.vendorId = :vendorId', { vendorId })
        .andWhere('vo.status IN (:...statuses)', { statuses: VENDOR_SALE_STATUSES })
        .andWhere('vo.createdAt >= :since', { since })
        .getRawOne<{ orders: string; sales: string; earnings: string }>(),
      repo
        .createQueryBuilder('vo')
        .select('vo.status', 'status')
        .addSelect('COUNT(*)', 'count')
        .where('vo.vendorId = :vendorId', { vendorId })
        .andWhere('vo.createdAt >= :since', { since })
        .groupBy('vo.status')
        .getRawMany<{ status: string; count: string }>(),
      repo.countBy({
        vendorId,
        status: In([VendorOrderStatus.PENDING, VendorOrderStatus.CONFIRMED, VendorOrderStatus.PROCESSING]),
      }),
      this.dataSource
        .getRepository(Product)
        .createQueryBuilder('p')
        .select('p.status', 'status')
        .addSelect('COUNT(*)::int', 'count')
        .where('p.vendorId = :vendorId', { vendorId })
        .groupBy('p.status')
        .getRawMany<{ status: string; count: number }>(),
      this.productsService.lowStock(vendorId),
      this.ledger.balance(vendorId),
    ]);

    return {
      periodDays: days,
      orders: Number(sales?.orders ?? 0),
      sales: Number(sales?.sales ?? 0),
      earnings: Number(sales?.earnings ?? 0),
      ordersByStatus: Object.fromEntries(byStatus.map((r) => [r.status, Number(r.count)])),
      ordersToFulfil: toFulfil,
      productsByStatus: Object.fromEntries(products.map((p) => [p.status, p.count])),
      lowStock,
      balance: earnings,
    };
  }
}

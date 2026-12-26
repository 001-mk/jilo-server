import {
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  Injectable,
  Param,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsDateString, IsOptional, IsUUID } from 'class-validator';
import type { Request, Response } from 'express';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { PlatformPermission } from '../../common/permissions.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { AccessService } from '../access/access.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

export class ExportQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() to?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}

const MAX_ROWS = 50_000;
const rupees = (col: string) => `ROUND(${col}::numeric / 100, 2)`;

interface Report {
  label: string;
  /** Platform permission needed (any of). Seller exports use store.* via the vendor controller. */
  perms: PlatformPermission[];
  seller?: boolean;
  /** Turn the hidden `__token` column into a personal storefront unsubscribe link (newsletter export). */
  unsubscribeLinks?: boolean;
  /** `$1` = from, `$2` = to, `$3` = vendor id or null. */
  sql: string;
}

/** Every export filters by date ($1..$2) and optionally a seller ($3). Amounts in rupees. */
export const REPORTS: Record<string, Report> = {
  orders: {
    label: 'Orders (one row per seller package)',
    perms: ['orders.view'],
    seller: true,
    sql: `SELECT o."createdAt" AS "Date", o."orderNumber" AS "Order", vo."vendorOrderNumber" AS "Package", v."storeName" AS "Seller",
            o."contactEmail" AS "Customer email", o."paymentMethod" AS "Payment", o."paymentStatus" AS "Payment status", vo.status AS "Status",
            vo."deliveryMode" AS "Delivery", ${rupees('vo.subtotal')} AS "Subtotal", ${rupees('vo."platformDiscount" + vo."vendorDiscount"')} AS "Discounts",
            ${rupees('vo."vendorDiscount"')} AS "Seller-funded discount", ${rupees('vo."taxTotal"')} AS "Tax", ${rupees('vo."shippingTotal"')} AS "Shipping",
            ${rupees('vo.total')} AS "Total", ${rupees('vo."commissionAmount"')} AS "Commission", ${rupees('vo."vendorEarning"')} AS "Seller earning",
            ${rupees('vo."refundAmount"')} AS "Refunded", (o."shippingAddress"->>'city') AS "City", (o."shippingAddress"->>'postalCode') AS "Pincode"
          FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" JOIN vendors v ON v.id = vo."vendorId"
          WHERE o."createdAt" >= $1 AND o."createdAt" < $2 AND ($3::uuid IS NULL OR vo."vendorId" = $3) ORDER BY o."createdAt" DESC`,
  },
  'order-items': {
    label: 'Order lines with commission',
    perms: ['orders.view'],
    seller: true,
    sql: `SELECT o."createdAt" AS "Date", vo."vendorOrderNumber" AS "Package", v."storeName" AS "Seller", oi."productName" AS "Product", oi."variantTitle" AS "Variant",
            oi."variantSku" AS "SKU", oi."hsnCode" AS "HSN", oi.quantity AS "Qty", ${rupees('oi."unitPrice"')} AS "Unit price", ${rupees('oi."vendorUnitPrice"')} AS "Seller unit price",
            ${rupees('oi."taxAmount"')} AS "Tax", ${rupees('oi."lineTotal"')} AS "Line total", ${rupees('oi."commissionAmount"')} AS "Commission",
            (oi.commission->>'mode') AS "Rule mode", (oi.commission->>'scope') AS "Rule scope", vo.status AS "Status"
          FROM order_items oi JOIN vendor_orders vo ON vo.id = oi."vendorOrderId" JOIN orders o ON o.id = vo."orderId" JOIN vendors v ON v.id = vo."vendorId"
          WHERE o."createdAt" >= $1 AND o."createdAt" < $2 AND ($3::uuid IS NULL OR vo."vendorId" = $3) ORDER BY o."createdAt" DESC`,
  },
  vendors: {
    label: 'Sellers',
    perms: ['vendors.view'],
    sql: `SELECT v."createdAt" AS "Applied", v."storeName" AS "Store", v."contactEmail" AS "Email", v."contactPhone" AS "Phone", v.status AS "Status",
            v."kycStatus" AS "KYC", v.gstin AS "GSTIN", (v.address->>'city') AS "City", (v.address->>'state') AS "State", v."commissionRate" AS "Legacy commission %",
            v."approvedAt" AS "Approved", v."localDeliveryEnabled" AS "Local delivery", v."isFeatured" AS "Featured",
            (SELECT COUNT(*)::int FROM products p WHERE p."vendorId" = v.id AND p.status = 'active') AS "Live products",
            (SELECT ${rupees('COALESCE(SUM(vo.total - vo."cancelledAmount"), 0)')} FROM vendor_orders vo WHERE vo."vendorId" = v.id AND vo.status = 'delivered' AND vo."updatedAt" >= $1 AND vo."updatedAt" < $2) AS "Delivered sales in period"
          FROM vendors v WHERE ($3::uuid IS NULL OR v.id = $3) ORDER BY v."createdAt" DESC`,
  },
  customers: {
    label: 'Customers',
    perms: ['customers.view'],
    sql: `SELECT u."createdAt" AS "Joined", TRIM(CONCAT(u."firstName", ' ', u."lastName")) AS "Name", u.email AS "Email", u.phone AS "Phone", u.status AS "Status",
            (u."emailVerifiedAt" IS NOT NULL) AS "Email verified", u."lastLoginAt" AS "Last sign-in",
            (SELECT COUNT(*)::int FROM orders o WHERE o."userId" = u.id AND o."placedAt" IS NOT NULL) AS "Orders",
            (SELECT ${rupees('COALESCE(SUM(o."grandTotal"), 0)')} FROM orders o WHERE o."userId" = u.id AND o."paymentStatus" IN ('paid', 'partially_refunded')) AS "Paid total"
          FROM users u WHERE u.role = 'customer' AND u."createdAt" >= $1 AND u."createdAt" < $2 AND $3::uuid IS NULL ORDER BY u."createdAt" DESC`,
  },
  products: {
    label: 'Products & variants',
    perms: ['products.view'],
    seller: true,
    sql: `SELECT p.name AS "Product", pv.sku AS "SKU", pv.title AS "Variant", v."storeName" AS "Seller", c.name AS "Category", p.brand AS "Brand", p.status AS "Status",
            p."deliveryType" AS "Delivery", ${rupees('pv.price')} AS "Customer price", ${rupees('pv."vendorPrice"')} AS "Seller price", ${rupees('pv."compareAtPrice"')} AS "MRP",
            pv.stock AS "Stock", pv."isActive" AS "Variant active", p."taxRate" AS "GST %", p."hsnCode" AS "HSN", p."soldCount" AS "Sold", p."createdAt" AS "Created"
          FROM product_variants pv JOIN products p ON p.id = pv."productId" JOIN vendors v ON v.id = p."vendorId" LEFT JOIN categories c ON c.id = p."categoryId"
          WHERE p."createdAt" < $2 AND $1::timestamptz IS NOT NULL AND ($3::uuid IS NULL OR p."vendorId" = $3) ORDER BY v."storeName", p.name, pv.sku`,
  },
  inventory: {
    label: 'Stock levels and value',
    perms: ['inventory.view'],
    seller: true,
    sql: `SELECT v."storeName" AS "Seller", p.name AS "Product", pv.sku AS "SKU", pv.title AS "Variant", pv.stock AS "Stock",
            CASE WHEN pv.stock = 0 THEN 'out' WHEN pv.stock <= 5 THEN 'low' ELSE 'ok' END AS "Level",
            ${rupees('pv."vendorPrice"')} AS "Seller price", ${rupees('pv.stock * pv."vendorPrice"')} AS "Stock value",
            (SELECT COALESCE(SUM(-m.change), 0)::int FROM stock_movements m WHERE m."variantId" = pv.id AND m.reason = 'sale' AND m."createdAt" >= $1 AND m."createdAt" < $2) AS "Sold in period"
          FROM product_variants pv JOIN products p ON p.id = pv."productId" JOIN vendors v ON v.id = p."vendorId"
          WHERE p.status <> 'archived' AND pv."isActive" AND ($3::uuid IS NULL OR p."vendorId" = $3) ORDER BY pv.stock ASC`,
  },
  'stock-movements': {
    label: 'Stock movements',
    perms: ['inventory.view'],
    seller: true,
    sql: `SELECT m."createdAt" AS "Date", v."storeName" AS "Seller", p.name AS "Product", pv.sku AS "SKU", m.change AS "Change", m.balance AS "Balance after",
            m.reason AS "Reason", m.ref AS "Reference"
          FROM stock_movements m JOIN product_variants pv ON pv.id = m."variantId" JOIN products p ON p.id = m."productId" JOIN vendors v ON v.id = m."vendorId"
          WHERE m."createdAt" >= $1 AND m."createdAt" < $2 AND ($3::uuid IS NULL OR m."vendorId" = $3) ORDER BY m."createdAt" DESC`,
  },
  returns: {
    label: 'Returns, refunds and replacements',
    perms: ['returns.view'],
    seller: true,
    sql: `SELECT r."createdAt" AS "Requested", r."returnNumber" AS "Return", vo."vendorOrderNumber" AS "Package", v."storeName" AS "Seller", r.reason AS "Reason",
            r.resolution AS "Resolution", r.responsibility AS "Responsible", r.status AS "Status", r."inspectionCondition" AS "Inspection",
            ${rupees('r."grossAmount"')} AS "Value", ${rupees('r."customerDeduction"')} AS "Return fee", ${rupees('r."vendorPenalty"')} AS "Seller charge",
            ${rupees('r."refundAmount"')} AS "Refunded", r."refundStatus" AS "Refund status", r."receivedAt" AS "Completed"
          FROM return_requests r JOIN vendor_orders vo ON vo.id = r."vendorOrderId" JOIN vendors v ON v.id = r."vendorId"
          WHERE r."createdAt" >= $1 AND r."createdAt" < $2 AND ($3::uuid IS NULL OR r."vendorId" = $3) ORDER BY r."createdAt" DESC`,
  },
  ledger: {
    label: 'Seller ledger',
    perms: ['finance.view'],
    seller: true,
    sql: `SELECT l."createdAt" AS "Date", v."storeName" AS "Seller", l.type AS "Type", ${rupees('l.amount')} AS "Amount", l.note AS "Note",
            vo."vendorOrderNumber" AS "Package", l."availableAt" AS "Available from"
          FROM vendor_ledger_entries l JOIN vendors v ON v.id = l."vendorId" LEFT JOIN vendor_orders vo ON vo.id = l."vendorOrderId"
          WHERE l."createdAt" >= $1 AND l."createdAt" < $2 AND ($3::uuid IS NULL OR l."vendorId" = $3) ORDER BY l."createdAt" DESC`,
  },
  payouts: {
    label: 'Seller settlements (payouts)',
    perms: ['finance.view'],
    seller: true,
    sql: `SELECT po."createdAt" AS "Created", v."storeName" AS "Seller", ${rupees('po.amount')} AS "Amount", po.status AS "Status", po.mode AS "Mode",
            po.reference AS "Reference", po."providerPayoutId" AS "Provider id", po."paidAt" AS "Paid", po."failureReason" AS "Failure"
          FROM payouts po JOIN vendors v ON v.id = po."vendorId"
          WHERE po."createdAt" >= $1 AND po."createdAt" < $2 AND ($3::uuid IS NULL OR po."vendorId" = $3) ORDER BY po."createdAt" DESC`,
  },
  payments: {
    label: 'Online payments',
    perms: ['payments.view', 'finance.view'],
    sql: `SELECT p."createdAt" AS "Date", o."orderNumber" AS "Order", p.provider AS "Gateway", p."providerOrderId" AS "Gateway order", p."providerPaymentId" AS "Payment id",
            ${rupees('p.amount')} AS "Amount", p.status AS "Status", p."failureReason" AS "Failure", p."capturedAt" AS "Captured"
          FROM payments p JOIN orders o ON o.id = p."orderId"
          WHERE p."createdAt" >= $1 AND p."createdAt" < $2 AND $3::uuid IS NULL ORDER BY p."createdAt" DESC`,
  },
  cod: {
    label: 'Cash-on-delivery collections',
    perms: ['payments.view', 'finance.view'],
    sql: `SELECT vo."updatedAt" AS "Last update", o."orderNumber" AS "Order", vo."vendorOrderNumber" AS "Package", v."storeName" AS "Seller", vo.status AS "Status",
            ${rupees('vo.total - vo."cancelledAmount"')} AS "Amount", vo."codRemittedAt" AS "Remitted", vo."codRemittanceRef" AS "Remittance ref"
          FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" JOIN vendors v ON v.id = vo."vendorId"
          WHERE o."paymentMethod" = 'cod' AND vo."replacementForReturnId" IS NULL AND o."createdAt" >= $1 AND o."createdAt" < $2 AND ($3::uuid IS NULL OR vo."vendorId" = $3)
          ORDER BY o."createdAt" DESC`,
  },
  commission: {
    label: 'Commission earned by seller',
    perms: ['finance.view', 'commission.manage'],
    sql: `SELECT v."storeName" AS "Seller", COUNT(DISTINCT vo.id)::int AS "Delivered packages", ${rupees('COALESCE(SUM(vo.subtotal), 0)')} AS "Sales",
            ${rupees('COALESCE(SUM(vo."commissionAmount"), 0)')} AS "Commission", ${rupees('COALESCE(SUM(vo."vendorEarning"), 0)')} AS "Seller earnings",
            ROUND(100.0 * COALESCE(SUM(vo."commissionAmount"), 0) / NULLIF(SUM(vo.subtotal), 0), 2) AS "Effective %"
          FROM vendor_orders vo JOIN vendors v ON v.id = vo."vendorId"
          WHERE vo.status = 'delivered' AND vo."updatedAt" >= $1 AND vo."updatedAt" < $2 AND ($3::uuid IS NULL OR vo."vendorId" = $3)
          GROUP BY v."storeName" ORDER BY SUM(vo."commissionAmount") DESC NULLS LAST`,
  },
  newsletter: {
    label: 'Newsletter subscribers',
    perms: ['settings.manage'],
    // Campaigns are sent from an outside tool, so each row carries its own one-click unsubscribe link.
    unsubscribeLinks: true,
    sql: `SELECT "createdAt" AS "Subscribed", email AS "Email", status AS "Status", source AS "Source", "unsubscribedAt" AS "Unsubscribed",
                 CASE WHEN status = 'subscribed' THEN token END AS "__token"
          FROM newsletter_subscribers WHERE "createdAt" >= $1 AND "createdAt" < $2 AND $3::uuid IS NULL ORDER BY "createdAt" DESC`,
  },
};

/** CSV cell: quoted, and text that a spreadsheet would run as a formula is neutralised. */
function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean') return String(value);
  let text = typeof value === 'string' ? value : JSON.stringify(value);
  // Numeric strings from Postgres (ROUND, bigint) stay numbers; other text starting with = + - @ is defused.
  if (/^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?$/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

@Injectable()
export class ExportsService {
  private readonly webAppUrl: string;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.webAppUrl = config.get('webAppUrl', { infer: true });
  }

  catalog(permissions: Set<PlatformPermission>) {
    return Object.entries(REPORTS)
      .filter(([, r]) => r.perms.some((p) => permissions.has(p)))
      .map(([key, r]) => ({ key, label: r.label }));
  }

  sellerCatalog() {
    return Object.entries(REPORTS)
      .filter(([, r]) => r.seller)
      .map(([key, r]) => ({ key, label: r.label }));
  }

  async send(kind: string, q: ExportQueryDto, vendorId: string | null, actorId: string, res: Response) {
    const report = REPORTS[kind];
    if (!report) throw new BadRequestException('Unknown report');
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86_400_000);
    if (from >= to) throw new BadRequestException('The start date must be before the end date');
    const rows = (await this.dataSource.query(`${report.sql} LIMIT ${MAX_ROWS}`, [
      from,
      to,
      vendorId ?? q.vendorId ?? null,
    ])) as Record<string, unknown>[];
    if (report.unsubscribeLinks)
      for (const r of rows) {
        const token = r.__token;
        delete r.__token;
        r['Unsubscribe link'] =
          typeof token === 'string' && token ? `${this.webAppUrl}/newsletter/unsubscribe/?token=${encodeURIComponent(token)}` : '';
      }
    const headers = rows.length ? Object.keys(rows[0]!) : ['No rows for this period'];
    const lines = [headers.map(cell).join(','), ...rows.map((r) => headers.map((h) => cell(r[h])).join(','))];
    const name = `${kind}_${from.toISOString().slice(0, 10)}_${to.toISOString().slice(0, 10)}.csv`;
    this.audit.record({
      action: 'report.exported',
      entityType: 'report',
      entityId: kind,
      metadata: { by: actorId, rows: rows.length, vendorId, from, to },
    });
    res.set({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'private, no-store',
    });
    // BOM so Excel opens UTF-8 (₹, Indian names) correctly.
    res.send(`﻿${lines.join('\r\n')}\r\n`);
  }
}

@ApiTags('admin / reports')
@Roles(...STAFF_ROLES)
@Controller('admin/reports')
export class AdminExportsController {
  constructor(
    private readonly exports: ExportsService,
    private readonly access: AccessService,
  ) {}

  @Can('reports.export')
  @Get()
  async list(@CurrentUser() user: AuthUser) {
    return this.exports.catalog(await this.access.staffPermissions(user));
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Can('reports.export')
  @Get(':kind.csv')
  async download(
    @CurrentUser() user: AuthUser,
    @Param('kind') kind: string,
    @Query() q: ExportQueryDto,
    @Req() _req: Request,
    @Res() res: Response,
  ) {
    const report = REPORTS[kind];
    if (!report) throw new BadRequestException('Unknown report');
    const perms = await this.access.staffPermissions(user);
    if (!report.perms.some((p) => perms.has(p))) throw new ForbiddenException('You do not have access to this report');
    return this.exports.send(kind, q, null, user.id, res);
  }
}

@ApiTags('vendor / reports')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/reports')
export class VendorExportsController {
  constructor(private readonly exports: ExportsService) {}

  @Can('store.analytics', 'store.finance', 'store.orders', 'store.products')
  @Get()
  list() {
    return this.exports.sellerCatalog();
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Can('store.analytics', 'store.finance')
  @Get(':kind.csv')
  download(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('kind') kind: string,
    @Query() q: ExportQueryDto,
    @Res() res: Response,
  ) {
    if (!REPORTS[kind]?.seller) throw new BadRequestException('Unknown report');
    // A seller only ever sees their own rows: the vendor id comes from the session, never the query.
    return this.exports.send(kind, { from: q.from, to: q.to }, vendor.id, user.id, res);
  }
}

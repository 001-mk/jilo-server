import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import type { AuthUser } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { LedgerEntryType } from './ledger-entry.entity.js';
import { likeTerm } from '../../common/utils/text.util.js';
import { LedgerService } from './ledger.service.js';

const num = (v: unknown) => Number(v ?? 0);

@Injectable()
export class FinanceService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
  ) {}

  /**
   * Platform money overview for a period. All amounts in minor units.
   * netRevenue = commission earned on delivered orders − platform-funded coupon discounts.
   */
  /**
   * TCS (GST s.52) and TDS (s.194-O) withheld per seller in a period, net of reversals for returns.
   * This is what the marketplace deposits and reports (GSTR-8 / TDS return); sellers claim it as credit.
   */
  async withholding(from: Date, to: Date, vendorId?: string) {
    if (from >= to) throw new BadRequestException('"from" must be before "to"');
    const rows = (await this.dataSource.query(
      `SELECT v.id AS "vendorId", v."storeName", v.gstin,
              COALESCE(-SUM(e.amount) FILTER (WHERE e.type IN ('tcs', 'tcs_reversal')), 0)::bigint AS tcs,
              COALESCE(-SUM(e.amount) FILTER (WHERE e.type IN ('tds', 'tds_reversal')), 0)::bigint AS tds,
              COUNT(DISTINCT e."vendorOrderId") FILTER (WHERE e.type = 'tcs')::int AS orders
         FROM vendor_ledger_entries e JOIN vendors v ON v.id = e."vendorId"
        WHERE e.type IN ('tcs', 'tcs_reversal', 'tds', 'tds_reversal')
          AND e."createdAt" >= $1 AND e."createdAt" < $2 AND ($3::uuid IS NULL OR e."vendorId" = $3)
        GROUP BY v.id ORDER BY tcs DESC`,
      [from, to, vendorId ?? null],
    )) as { vendorId: string; storeName: string; gstin: string | null; tcs: string; tds: string; orders: number }[];
    const sellers = rows.map((r) => ({ ...r, tcs: Number(r.tcs), tds: Number(r.tds) }));
    return {
      from,
      to,
      totals: { tcs: sellers.reduce((s, r) => s + r.tcs, 0), tds: sellers.reduce((s, r) => s + r.tds, 0) },
      sellers,
    };
  }

  async summary(from: Date, to: Date) {
    if (from >= to) throw new BadRequestException('"from" must be before "to"');
    const params = [from, to];
    const [[orders], [payments], [refunds], [delivered], [payouts]] = (await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*) AS count, COALESCE(SUM("grandTotal"),0) AS gmv,
                COALESCE(SUM("grandTotal") FILTER (WHERE "paymentMethod"='cod'),0) AS cod
           FROM orders WHERE status IN ('placed','in_progress','completed') AND "placedAt" >= $1 AND "placedAt" < $2`,
        params,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(amount),0) AS captured FROM payments
          WHERE status='captured' AND "capturedAt" >= $1 AND "capturedAt" < $2`,
        params,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM("refundAmount") FILTER (WHERE "refundStatus"='processed'),0) AS processed,
                COALESCE(SUM("refundAmount") FILTER (WHERE "refundStatus"='pending'),0) AS pending,
                COUNT(*) FILTER (WHERE "refundStatus"='failed') AS failed
           FROM vendor_orders WHERE "updatedAt" >= $1 AND "updatedAt" < $2`,
        params,
      ),
      this.dataSource.query(
        `SELECT COUNT(*) AS count, COALESCE(SUM(total - "cancelledAmount"),0) AS sales, COALESCE(SUM("commissionAmount"),0) AS commission,
                COALESCE(SUM("platformDiscount"),0) AS "platformDiscount", COALESCE(SUM("vendorEarning"),0) AS "vendorEarning"
           FROM vendor_orders WHERE status='delivered' AND "deliveredAt" >= $1 AND "deliveredAt" < $2`,
        params,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(amount) FILTER (WHERE status='paid'),0) AS paid,
                COALESCE(SUM(amount) FILTER (WHERE status IN ('pending','processing')),0) AS "inProgress",
                COUNT(*) FILTER (WHERE status='failed') AS failed
           FROM payouts WHERE "createdAt" >= $1 AND "createdAt" < $2`,
        params,
      ),
    ])) as Record<string, unknown>[][];

    return {
      period: { from, to },
      orders: { count: num(orders?.count), gmv: num(orders?.gmv), codGmv: num(orders?.cod) },
      onlinePaymentsCaptured: num(payments?.captured),
      refunds: {
        processed: num(refunds?.processed),
        pending: num(refunds?.pending),
        failedCount: num(refunds?.failed),
      },
      delivered: {
        count: num(delivered?.count),
        sales: num(delivered?.sales),
        commission: num(delivered?.commission),
        platformDiscounts: num(delivered?.platformDiscount),
        vendorEarnings: num(delivered?.vendorEarning),
        netRevenue: num(delivered?.commission) - num(delivered?.platformDiscount),
      },
      payouts: { paid: num(payouts?.paid), inProgress: num(payouts?.inProgress), failedCount: num(payouts?.failed) },
      /** Right now, not limited to the period: what the platform owes all vendors. */
      vendorPayablesNow: await this.ledger.totalPayable(),
    };
  }

  /** Daily marketplace numbers for charts: order value placed, net commission earned, refunds paid. */
  async trend(days: number) {
    const rows = (await this.dataSource.query(
      `WITH d AS (
         SELECT generate_series(date_trunc('day', now()) - ($1::int - 1) * interval '1 day', date_trunc('day', now()), interval '1 day') AS day
       )
       SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
              COALESCE(o.gmv, 0)::bigint AS gmv, COALESCE(o.orders, 0)::int AS orders,
              COALESCE(c.net, 0)::bigint AS "netRevenue", COALESCE(r.refunds, 0)::bigint AS refunds
         FROM d
         LEFT JOIN (SELECT date_trunc('day', "placedAt") AS day, SUM("grandTotal") AS gmv, COUNT(*) AS orders FROM orders
                     WHERE status IN ('placed', 'in_progress', 'completed') AND "placedAt" >= now() - $1::int * interval '1 day' GROUP BY 1) o ON o.day = d.day
         LEFT JOIN (SELECT date_trunc('day', "deliveredAt") AS day, SUM("commissionAmount" - "platformDiscount") AS net FROM vendor_orders
                     WHERE status = 'delivered' AND "deliveredAt" >= now() - $1::int * interval '1 day' GROUP BY 1) c ON c.day = d.day
         LEFT JOIN (SELECT date_trunc('day', "updatedAt") AS day, SUM("refundAmount") AS refunds FROM vendor_orders
                     WHERE "refundStatus" = 'processed' AND "updatedAt" >= now() - $1::int * interval '1 day' GROUP BY 1) r ON r.day = d.day
        ORDER BY d.day`,
      [days],
    )) as { day: string; gmv: string; orders: number; netRevenue: string; refunds: string }[];
    return rows.map((r) => ({
      day: r.day,
      gmv: num(r.gmv),
      orders: num(r.orders),
      netRevenue: num(r.netRevenue),
      refunds: num(r.refunds),
    }));
  }

  /** What the platform owes each store right now (available vs still on hold), largest first. */
  async balances(query: { skip: number; limit: number; page: number; search?: string; payable?: 'true' | 'false' }) {
    const where = [`v.status IN ('approved', 'suspended')`];
    const params: unknown[] = [];
    if (query.search) {
      params.push(likeTerm(query.search));
      where.push(`v."storeName" ILIKE $${params.length}`);
    }
    const having =
      query.payable === 'true' ? `HAVING COALESCE(SUM(l.amount) FILTER (WHERE l."availableAt" <= now()), 0) > 0` : '';
    const base = `FROM vendors v LEFT JOIN vendor_ledger_entries l ON l."vendorId" = v.id WHERE ${where.join(' AND ')} GROUP BY v.id ${having}`;
    const [rows, [count]] = (await Promise.all([
      this.dataSource.query(
        `SELECT v.id, v."storeName", v.status, v."bankAccountLast4", v."bankAccountUpdatedAt",
                COALESCE(SUM(l.amount) FILTER (WHERE l."availableAt" <= now()), 0)::bigint AS available,
                COALESCE(SUM(l.amount) FILTER (WHERE l."availableAt" > now()), 0)::bigint AS "onHold",
                (SELECT MAX(p."paidAt") FROM payouts p WHERE p."vendorId" = v.id AND p.status = 'paid') AS "lastPaidAt",
                EXISTS (SELECT 1 FROM payouts p WHERE p."vendorId" = v.id AND p.status IN ('pending', 'processing')) AS "payoutInProgress"
           ${base} ORDER BY available DESC, v."storeName" LIMIT ${query.limit} OFFSET ${query.skip}`,
        params,
      ),
      this.dataSource.query(`SELECT COUNT(*)::int AS total FROM (SELECT v.id ${base}) t`, params),
    ])) as [Record<string, unknown>[], { total: number }[]];
    const items = rows.map((r) => ({
      vendorId: r.id as string,
      storeName: r.storeName as string,
      status: r.status as string,
      bankAccountLast4: (r.bankAccountLast4 as string | null) ?? null,
      bankAccountUpdatedAt: r.bankAccountUpdatedAt ?? null,
      available: num(r.available),
      onHold: num(r.onHold),
      lastPaidAt: r.lastPaidAt ?? null,
      payoutInProgress: Boolean(r.payoutInProgress),
    }));
    const total = Number(count?.total ?? 0);
    return { items, total, page: query.page, limit: query.limit, totalPages: Math.ceil(total / query.limit) };
  }

  /** Manual correction (e.g. damaged-goods compensation, penalty). Always audited, reason required. */
  async adjust(actor: AuthUser, vendorId: string, amount: number, note: string, req: Request) {
    if (amount === 0) throw new BadRequestException('Amount must not be zero');
    await this.dataSource.transaction((manager) =>
      this.ledger.post(manager, {
        vendorId,
        type: LedgerEntryType.ADJUSTMENT,
        amount,
        note,
        createdById: actor.id,
      }),
    );
    this.audit.record({
      action: 'finance.ledger_adjustment',
      entityType: 'vendor',
      entityId: vendorId,
      metadata: { amount, note },
      req,
    });
    return this.ledger.balance(vendorId);
  }
}

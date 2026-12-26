import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager, type FindOptionsWhere } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { paginate, type PaginationQueryDto } from '../../common/utils/pagination.js';
import type { VendorOrder } from '../orders/entities/vendor-order.entity.js';
import { taxableValue } from './withholding.js';
import { LedgerEntry, LedgerEntryType } from './ledger-entry.entity.js';

export interface VendorBalance {
  currency: string;
  /** Can be paid out now. May be negative after a return. */
  available: number;
  /** Earned but still inside the return/hold window. */
  onHold: number;
  /** available + onHold. */
  total: number;
  holdDays: number;
}

interface NewEntry {
  vendorId: string;
  type: LedgerEntryType;
  amount: number;
  availableAt?: Date;
  vendorOrderId?: string | null;
  payoutId?: string | null;
  returnRequestId?: string | null;
  note?: string | null;
  createdById?: string | null;
}

const REVERSALS = [
  [LedgerEntryType.TCS_REVERSAL, 'GST TCS'],
  [LedgerEntryType.TDS_REVERSAL, 'TDS 194-O'],
] as const;

/** Withheld tax not yet given back for a vendor order (positive number). */
const outstandingWithheld = (sums: Record<string, number>, reversal: LedgerEntryType): number => {
  const withheld = reversal === LedgerEntryType.TCS_REVERSAL ? (sums.tcs ?? 0) : (sums.tds ?? 0);
  return Math.max(0, -withheld - (sums[reversal] ?? 0));
};

@Injectable()
export class LedgerService {
  private readonly holdDays: number;
  private readonly currency: string;
  private readonly withholding: { enabled: boolean; tcsPercent: number; tdsPercent: number };

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    config: ConfigService<AppConfig, true>,
  ) {
    const commerce = config.get('commerce', { infer: true });
    this.holdDays = commerce.payoutHoldDays;
    this.currency = commerce.currency;
    this.withholding = commerce.taxWithholding;
  }

  /**
   * Serialises all money movements of one vendor: every posting first locks the vendor row,
   * so balance checks and inserts for the same vendor never interleave.
   */
  async lockVendor(manager: EntityManager, vendorId: string): Promise<void> {
    await manager.query('SELECT id FROM vendors WHERE id = $1 FOR UPDATE', [vendorId]);
  }

  /** Inserts an entry; returns false if this automatic posting already exists (idempotent). */
  async post(manager: EntityManager, entry: NewEntry): Promise<boolean> {
    await this.lockVendor(manager, entry.vendorId);
    const result = await manager
      .createQueryBuilder()
      .insert()
      .into(LedgerEntry)
      .values({
        vendorId: entry.vendorId,
        type: entry.type,
        amount: entry.amount,
        currency: this.currency,
        availableAt: entry.availableAt ?? new Date(),
        vendorOrderId: entry.vendorOrderId ?? null,
        payoutId: entry.payoutId ?? null,
        returnRequestId: entry.returnRequestId ?? null,
        note: entry.note ?? null,
        createdById: entry.createdById ?? null,
      })
      .orIgnore()
      .execute();
    return Boolean(result.identifiers[0]);
  }

  /**
   * Vendor order delivered: credit the earning, available after the hold window, and withhold
   * GST TCS and income-tax TDS on the taxable value (when enabled). Idempotent per vendor order.
   */
  async creditSale(manager: EntityManager, vo: VendorOrder, deliveredAt: Date) {
    const availableAt = new Date(deliveredAt.getTime() + this.holdDays * 24 * 60 * 60 * 1000);
    const posted = await this.post(manager, {
      vendorId: vo.vendorId,
      type: LedgerEntryType.SALE,
      amount: vo.vendorEarning,
      availableAt,
      vendorOrderId: vo.id,
      note: `Order ${vo.vendorOrderNumber} delivered`,
    });
    if (!posted) return posted;
    // Paid through Razorpay Route: offset the sale so it is never paid out again by a payout.
    const [route] = (await manager.query(
      `SELECT (amount - "amountReversed")::bigint AS net FROM vendor_transfers WHERE "vendorOrderId" = $1 AND status NOT IN ('failed', 'reversed')`,
      [vo.id],
    )) as { net: string }[];
    if (route && Number(route.net) > 0) {
      await this.post(manager, {
        vendorId: vo.vendorId,
        type: LedgerEntryType.ROUTE_TRANSFER,
        amount: -Number(route.net),
        availableAt,
        vendorOrderId: vo.id,
        note: `Order ${vo.vendorOrderNumber} paid via Razorpay Route`,
      });
    }
    if (!this.withholding.enabled) return posted;

    const [order] = (await manager.query('SELECT "pricesIncludeTax" FROM orders WHERE id = $1', [vo.orderId])) as {
      pricesIncludeTax: boolean;
    }[];
    const base = taxableValue(vo, order?.pricesIncludeTax ?? true);
    const tcs = Math.round((base * this.withholding.tcsPercent) / 100);
    const tds = Math.round((base * this.withholding.tdsPercent) / 100);
    for (const [type, amount, label] of [
      [LedgerEntryType.TCS, tcs, 'GST TCS'],
      [LedgerEntryType.TDS, tds, 'TDS 194-O'],
    ] as const) {
      if (amount > 0) {
        await this.post(manager, {
          vendorId: vo.vendorId,
          type,
          amount: -amount,
          availableAt,
          vendorOrderId: vo.id,
          note: `${label} on order ${vo.vendorOrderNumber}`,
        });
      }
    }
    await manager.query('UPDATE vendor_orders SET "tcsAmount" = $1, "tdsAmount" = $2 WHERE id = $3', [tcs, tds, vo.id]);
    vo.tcsAmount = tcs;
    vo.tdsAmount = tds;
    return posted;
  }

  /**
   * Whole package returned after delivery (courier RTO or admin): take back whatever earning is
   * still credited and give back the remaining withheld tax. Item returns already posted are excluded.
   */
  async reverseSale(manager: EntityManager, vo: Pick<VendorOrder, 'id' | 'vendorId' | 'vendorOrderNumber'>) {
    const sums = await this.sumsFor(manager, vo.id);
    if (!sums.sale) return false;
    const posted = await this.post(manager, {
      vendorId: vo.vendorId,
      type: LedgerEntryType.RETURN,
      amount: -(sums.sale + sums.return),
      vendorOrderId: vo.id,
      note: `Order ${vo.vendorOrderNumber} returned`,
    });
    for (const [reversal, label] of REVERSALS) {
      const outstanding = outstandingWithheld(sums, reversal);
      if (posted && outstanding > 0) {
        await this.post(manager, {
          vendorId: vo.vendorId,
          type: reversal,
          amount: outstanding,
          vendorOrderId: vo.id,
          note: `${label} reversed: order ${vo.vendorOrderNumber} returned`,
        });
      }
    }
    return posted;
  }

  /**
   * Some items of a delivered package came back: take back their share of the earning (shipping
   * stays with the seller) and give back their share of the withheld TCS/TDS. `share` = returned
   * gross value / package gross value. Idempotent per return request.
   */
  async reverseItems(
    manager: EntityManager,
    vo: Pick<
      VendorOrder,
      'id' | 'vendorId' | 'vendorOrderNumber' | 'vendorEarning' | 'shippingTotal' | 'tcsAmount' | 'tdsAmount'
    >,
    returnRequestId: string,
    returnNumber: string,
    share: number,
  ): Promise<boolean> {
    const sums = await this.sumsFor(manager, vo.id);
    if (!sums.sale) return false;
    const ratio = Math.min(Math.max(share, 0), 1);
    // Never take back more than is still credited for this package.
    const remaining = sums.sale + sums.return;
    const debit = Math.min(Math.round((vo.vendorEarning - vo.shippingTotal) * ratio), remaining);
    const posted = await this.post(manager, {
      vendorId: vo.vendorId,
      type: LedgerEntryType.RETURN,
      amount: -debit,
      vendorOrderId: vo.id,
      returnRequestId,
      note: `Return ${returnNumber} (order ${vo.vendorOrderNumber})`,
    });
    if (!posted) return false;
    for (const [reversal, label] of REVERSALS) {
      const withheld = reversal === LedgerEntryType.TCS_REVERSAL ? vo.tcsAmount : vo.tdsAmount;
      const credit = Math.min(Math.round(withheld * ratio), outstandingWithheld(sums, reversal));
      if (credit > 0) {
        await this.post(manager, {
          vendorId: vo.vendorId,
          type: reversal,
          amount: credit,
          vendorOrderId: vo.id,
          returnRequestId,
          note: `${label} reversed: return ${returnNumber}`,
        });
      }
    }
    return true;
  }

  /** Net amount per entry type for one vendor order. */
  private async sumsFor(manager: EntityManager, vendorOrderId: string): Promise<Record<string, number>> {
    const rows = (await manager.query(
      `SELECT type, COALESCE(SUM(amount), 0)::bigint AS total FROM vendor_ledger_entries WHERE "vendorOrderId" = $1 GROUP BY type`,
      [vendorOrderId],
    )) as { type: string; total: string }[];
    const sums: Record<string, number> = { sale: 0, return: 0 };
    for (const r of rows) sums[r.type] = Number(r.total);
    return sums;
  }

  async balance(vendorId: string, manager: EntityManager = this.dataSource.manager): Promise<VendorBalance> {
    const [row] = (await manager.query(
      `SELECT COALESCE(SUM(amount) FILTER (WHERE "availableAt" <= now()), 0)::bigint AS available,
              COALESCE(SUM(amount) FILTER (WHERE "availableAt" > now()), 0)::bigint AS "onHold"
         FROM vendor_ledger_entries WHERE "vendorId" = $1`,
      [vendorId],
    )) as { available: string; onHold: string }[];
    const available = Number(row?.available ?? 0);
    const onHold = Number(row?.onHold ?? 0);
    return { currency: this.currency, available, onHold, total: available + onHold, holdDays: this.holdDays };
  }

  async entries(query: PaginationQueryDto & { type?: LedgerEntryType }, vendorId?: string) {
    const where: FindOptionsWhere<LedgerEntry> = {};
    if (vendorId) where.vendorId = vendorId;
    if (query.type) where.type = query.type;
    const [items, total] = await this.dataSource.getRepository(LedgerEntry).findAndCount({
      where,
      relations: { vendor: true },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(
      items.map(({ vendor, ...e }) => ({
        ...e,
        vendor: vendor ? { id: vendor.id, storeName: vendor.storeName } : undefined,
      })),
      total,
      query,
    );
  }

  /** Sum of every vendor's balance: what the platform currently owes sellers. */
  async totalPayable(): Promise<number> {
    const [row] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(amount), 0)::bigint AS total FROM vendor_ledger_entries`,
    )) as { total: string }[];
    return Number(row?.total ?? 0);
  }
}

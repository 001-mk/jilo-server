import { recordIntegrationFailure } from '../trust/integration-monitor.js';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, type EntityManager } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { decryptField } from '../../common/utils/crypto.util.js';
import { paginate, type PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { LedgerEntryType } from '../finance/ledger-entry.entity.js';
import { LedgerService } from '../finance/ledger.service.js';
import { taxableValue } from '../finance/withholding.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { RazorpayService } from './razorpay.service.js';

const MIN_TRANSFER = 100; // Razorpay minimum: ₹1
const ROUTE_ACTIVE = 'activated';

export interface RouteOnboardInput {
  businessType: string;
  stakeholderName: string;
  subcategory: string;
}

interface TransferRow {
  id: string;
  vendorOrderId: string;
  vendorId: string;
  providerTransferId: string;
  amount: number;
  amountReversed: number;
  status: string;
}

/**
 * Razorpay Route: each approved seller gets a linked account; when a customer's online payment is
 * captured, each seller's share is transferred to it and held. On delivery the hold is set to end
 * after the return window; cancellations and returns reverse the seller's part. If a reversal fails
 * (money already settled), the seller's ledger goes negative and the shortfall is deducted from their
 * next transfers. Cash-on-delivery orders and sellers without an active linked account keep using
 * payouts. Ledger: the sale is offset by a route_transfer entry so it can't be paid out twice.
 */
@Injectable()
export class RouteService {
  private readonly logger = new Logger(RouteService.name);
  private readonly enabledFlag: boolean;
  private readonly key: Buffer;
  private readonly holdDays: number;
  private readonly withholding: AppConfig['commerce']['taxWithholding'];

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly razorpay: RazorpayService,
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.enabledFlag = config.get('razorpay', { infer: true }).routeEnabled;
    this.key = config.get('encryptionKey', { infer: true });
    const commerce = config.get('commerce', { infer: true });
    this.holdDays = commerce.payoutHoldDays;
    this.withholding = commerce.taxWithholding;
  }

  get enabled() {
    return this.enabledFlag && this.razorpay.enabled;
  }

  // ---------------- onboarding ----------------

  async onboard(vendorId: string, input: RouteOnboardInput, req: Request) {
    if (!this.enabled) throw new BadRequestException('Razorpay Route is not enabled (ROUTE_ENABLED and Razorpay keys)');
    const [v] = (await this.dataSource.query(
      `SELECT id, "storeName", "contactEmail", "contactPhone", address, gstin, "panEncrypted", "bankAccountEncrypted", "routeAccountId", status FROM vendors WHERE id = $1`,
      [vendorId],
    )) as {
      id: string;
      storeName: string;
      contactEmail: string;
      contactPhone: string;
      status: string;
      routeAccountId: string | null;
      address: {
        line1: string;
        line2?: string | null;
        city: string;
        state: string;
        postalCode: string;
        country: string;
      };
      gstin: string | null;
      panEncrypted: string | null;
      bankAccountEncrypted: string | null;
    }[];
    if (!v) throw new NotFoundException('Seller not found');
    if (v.status !== 'approved') throw new BadRequestException('Only approved sellers can be connected');
    if (v.routeAccountId)
      throw new BadRequestException('This seller is already connected. Refresh the status instead.');
    if (!v.panEncrypted || !v.bankAccountEncrypted)
      throw new BadRequestException('The seller needs a PAN and a bank account on file first');
    const pan = decryptField(v.panEncrypted, this.key);
    const bank = JSON.parse(decryptField(v.bankAccountEncrypted, this.key)) as {
      accountHolderName: string;
      accountNumber: string;
      ifsc: string;
    };
    const phone = v.contactPhone.replace(/\D/g, '').slice(-10);

    const account = await this.razorpay.createLinkedAccount({
      email: v.contactEmail,
      phone,
      type: 'route',
      reference_id: v.id.replace(/-/g, '').slice(0, 20),
      legal_business_name: v.storeName,
      business_type: input.businessType,
      contact_name: input.stakeholderName,
      profile: {
        category: 'ecommerce',
        subcategory: input.subcategory,
        addresses: {
          registered: {
            street1: v.address.line1,
            street2: v.address.line2 || v.address.line1,
            city: v.address.city,
            state: v.address.state,
            postal_code: v.address.postalCode,
            country: v.address.country || 'IN',
          },
        },
      },
      legal_info: { pan, ...(v.gstin ? { gst: v.gstin } : {}) },
      notes: { vendorId: v.id },
    } as Parameters<RazorpayService['createLinkedAccount']>[0]);
    // Save the account id straight away so a later failure can be resumed instead of creating a duplicate.
    await this.dataSource.query(
      `UPDATE vendors SET "routeAccountId" = $2, "routeStatus" = 'created', "routeUpdatedAt" = now() WHERE id = $1`,
      [v.id, account.id],
    );
    try {
      await this.razorpay.createStakeholder(account.id, {
        name: input.stakeholderName,
        email: v.contactEmail,
        kyc: { pan },
      } as Parameters<RazorpayService['createStakeholder']>[1]);
      const product = await this.razorpay.requestRoute(account.id);
      const configured = await this.razorpay.setRouteSettlement(account.id, product.id, {
        accountNumber: bank.accountNumber,
        ifsc: bank.ifsc,
        beneficiaryName: bank.accountHolderName,
      });
      await this.setStatus(
        v.id,
        product.id,
        (configured as { activation_status?: string }).activation_status ?? 'requested',
        null,
      );
    } catch (err) {
      await this.dataSource.query(
        `UPDATE vendors SET "routeStatus" = 'failed', "routeStatusReason" = $2, "routeUpdatedAt" = now() WHERE id = $1`,
        [v.id, describe(err)],
      );
      throw new BadRequestException(`Razorpay rejected the setup: ${describe(err)}`);
    }
    this.audit.record({
      action: 'route.onboarded',
      entityType: 'vendor',
      entityId: v.id,
      metadata: { accountId: account.id },
      req,
    });
    return this.vendorRoute(v.id);
  }

  async refresh(vendorId: string) {
    const [v] = (await this.dataSource.query(`SELECT "routeAccountId", "routeProductId" FROM vendors WHERE id = $1`, [
      vendorId,
    ])) as { routeAccountId: string | null; routeProductId: string | null }[];
    if (!v?.routeAccountId || !v.routeProductId) throw new BadRequestException('This seller is not connected to Route');
    const product = (await this.razorpay.fetchRouteProduct(v.routeAccountId, v.routeProductId)) as {
      activation_status?: string;
      requirements?: { reason_code?: string; field_reference?: string }[];
    };
    const reason = product.requirements?.length
      ? product.requirements.map((r) => `${r.reason_code}: ${r.field_reference}`).join('; ')
      : null;
    await this.setStatus(vendorId, v.routeProductId, product.activation_status ?? 'requested', reason);
    return this.vendorRoute(vendorId);
  }

  /** The seller changed bank details: point Route settlements at the new account. */
  async syncBank(vendorId: string): Promise<void> {
    const [v] = (await this.dataSource.query(
      `SELECT "routeAccountId", "routeProductId", "bankAccountEncrypted" FROM vendors WHERE id = $1`,
      [vendorId],
    )) as {
      routeAccountId: string | null;
      routeProductId: string | null;
      bankAccountEncrypted: string | null;
    }[];
    if (!this.enabled || !v?.routeAccountId || !v.routeProductId || !v.bankAccountEncrypted) return;
    const bank = JSON.parse(decryptField(v.bankAccountEncrypted, this.key)) as {
      accountHolderName: string;
      accountNumber: string;
      ifsc: string;
    };
    try {
      await this.razorpay.setRouteSettlement(v.routeAccountId, v.routeProductId, {
        accountNumber: bank.accountNumber,
        ifsc: bank.ifsc,
        beneficiaryName: bank.accountHolderName,
      });
    } catch (err) {
      await this.dataSource.query(
        `UPDATE vendors SET "routeStatusReason" = $2, "routeUpdatedAt" = now() WHERE id = $1`,
        [vendorId, `Bank update failed: ${describe(err)}`],
      );
      void this.notifications.toStaff({
        type: 'route.bank_sync_failed',
        title: 'Route bank update failed',
        body: describe(err),
        link: `/vendors?id=${vendorId}`,
      });
    }
  }

  private async setStatus(vendorId: string, productId: string, status: string, reason: string | null) {
    await this.dataSource.query(
      `UPDATE vendors SET "routeProductId" = $2, "routeStatus" = $3, "routeStatusReason" = $4, "routeUpdatedAt" = now() WHERE id = $1`,
      [vendorId, productId, status, reason],
    );
  }

  async vendorRoute(vendorId: string) {
    const [v] = (await this.dataSource.query(
      `SELECT "routeAccountId", "routeStatus", "routeStatusReason", "routeUpdatedAt" FROM vendors WHERE id = $1`,
      [vendorId],
    )) as Record<string, unknown>[];
    return { enabled: this.enabled, ...v };
  }

  // ---------------- transfers ----------------

  /**
   * Transfer each connected seller's share of a captured online payment, held until delivery.
   * Idempotent (one transfer per seller package) and safe to call from verify, webhook and the sweep.
   */
  async ensureTransfers(orderId: string): Promise<number> {
    if (!this.enabled) return 0;
    return this.dataSource.transaction(async (m) => {
      await m.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`route:${orderId}`]);
      const [pay] = (await m.query(
        `SELECT p."providerPaymentId", o."pricesIncludeTax" FROM payments p JOIN orders o ON o.id = p."orderId"
          WHERE p."orderId" = $1 AND p.status = 'captured' AND o."paymentMethod" = 'razorpay' AND o."paymentStatus" = 'paid' LIMIT 1`,
        [orderId],
      )) as { providerPaymentId: string | null; pricesIncludeTax: boolean }[];
      if (!pay?.providerPaymentId) return 0;
      const packages = (await m.query(
        `SELECT vo.id, vo."vendorId", vo."vendorOrderNumber", vo."vendorEarning", vo.subtotal, vo."vendorDiscount", vo."taxTotal", v."routeAccountId"
           FROM vendor_orders vo JOIN vendors v ON v.id = vo."vendorId"
          WHERE vo."orderId" = $1 AND vo.status NOT IN ('cancelled', 'awaiting_payment') AND v."routeStatus" = $2 AND v."routeAccountId" IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM vendor_transfers t WHERE t."vendorOrderId" = vo.id)`,
        [orderId, ROUTE_ACTIVE],
      )) as {
        id: string;
        vendorId: string;
        vendorOrderNumber: string;
        vendorEarning: string;
        subtotal: string;
        vendorDiscount: string;
        taxTotal: string;
        routeAccountId: string;
      }[];
      const planned: { vo: (typeof packages)[number]; amount: number; recovery: number }[] = [];
      for (const p of packages) {
        const base = taxableValue(
          { subtotal: Number(p.subtotal), vendorDiscount: Number(p.vendorDiscount), taxTotal: Number(p.taxTotal) },
          pay.pricesIncludeTax,
        );
        const withheld = this.withholding.enabled
          ? Math.round((base * this.withholding.tcsPercent) / 100) +
            Math.round((base * this.withholding.tdsPercent) / 100)
          : 0;
        const due = Number(p.vendorEarning) - withheld;
        const recovery = Math.min(Math.max(0, due), await this.outstandingRecovery(m, p.vendorId));
        const amount = due - recovery;
        // Too small for Route (or fully used to recover a debt): the earning stays in the ledger and goes out by payout.
        if (amount >= MIN_TRANSFER) planned.push({ vo: p, amount, recovery });
      }
      if (!planned.length) return 0;
      let items: Awaited<ReturnType<RazorpayService['transferFromPayment']>>;
      try {
        items = await this.razorpay.transferFromPayment(
          pay.providerPaymentId,
          planned.map((t) => ({
            account: t.vo.routeAccountId,
            amount: t.amount,
            onHold: true,
            notes: { vendorOrder: t.vo.vendorOrderNumber },
          })),
        );
      } catch (err) {
        this.logger.error(`Route transfers for order ${orderId} failed: ${describe(err)}`);
        recordIntegrationFailure('route', 'transfer', describe(err), orderId);
        return 0; // the sweep retries
      }
      for (const [i, t] of planned.entries()) {
        // Match by the note we sent; fall back to request order.
        const item =
          items.find((x) => (x.notes as Record<string, string> | undefined)?.vendorOrder === t.vo.vendorOrderNumber) ??
          items[i];
        if (!item) continue;
        await m.query(
          `INSERT INTO vendor_transfers ("vendorOrderId", "vendorId", "providerPaymentId", "providerTransferId", amount, "recoveryDeducted", status, "settlementStatus")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT ("vendorOrderId") DO NOTHING`,
          [
            t.vo.id,
            t.vo.vendorId,
            pay.providerPaymentId,
            item.id,
            t.amount,
            t.recovery,
            item.status,
            item.settlement_status ?? 'on_hold',
          ],
        );
      }
      return planned.length;
    });
  }

  /**
   * What the seller still owes (negative ledger balance), minus what pending transfers already
   * deduct — so two orders in flight never recover the same debt twice.
   */
  private async outstandingRecovery(m: EntityManager, vendorId: string): Promise<number> {
    const [row] = (await m.query(
      `SELECT GREATEST(0, -(SELECT COALESCE(SUM(amount), 0) FROM vendor_ledger_entries WHERE "vendorId" = $1))
              - (SELECT COALESCE(SUM(t."recoveryDeducted"), 0) FROM vendor_transfers t
                  WHERE t."vendorId" = $1 AND t.status NOT IN ('failed', 'reversed')
                    AND NOT EXISTS (SELECT 1 FROM vendor_ledger_entries e WHERE e.type = 'route_transfer' AND e."vendorOrderId" = t."vendorOrderId")) AS due`,
      [vendorId],
    )) as { due: string }[];
    return Math.max(0, Number(row?.due ?? 0));
  }

  /** Delivered: release the hold once the return window is over. */
  async scheduleRelease(vendorOrderId: string, deliveredAt: Date): Promise<void> {
    const t = await this.transferFor(vendorOrderId);
    if (!t || t.status === 'failed' || t.status === 'reversed') return;
    const until = new Date(deliveredAt.getTime() + this.holdDays * 86_400_000);
    try {
      await this.razorpay.holdTransferUntil(t.providerTransferId, Math.floor(until.getTime() / 1000));
      await this.dataSource.query(`UPDATE vendor_transfers SET "onHoldUntil" = $2, "updatedAt" = now() WHERE id = $1`, [
        t.id,
        until,
      ]);
    } catch (err) {
      this.logger.error(`Could not schedule release of ${t.providerTransferId}: ${describe(err)}`);
      recordIntegrationFailure('route', 'release', describe(err), t.providerTransferId ?? undefined);
      void this.notifications.toStaff({
        type: 'route.hold_failed',
        title: 'Route transfer release not scheduled',
        body: `${describe(err)} (transfer ${t.providerTransferId})`,
        link: '/finance?tab=route',
      });
    }
  }

  /** Ledger offset posted with the sale on delivery (see LedgerService.creditSale). */
  async transferredAmount(m: EntityManager, vendorOrderId: string): Promise<number> {
    const [t] = (await m.query(
      `SELECT amount::bigint - "amountReversed"::bigint AS net FROM vendor_transfers WHERE "vendorOrderId" = $1 AND status NOT IN ('failed', 'reversed')`,
      [vendorOrderId],
    )) as { net: string }[];
    return t ? Math.max(0, Number(t.net)) : 0;
  }

  /**
   * Take back (part of) a seller's transfer before refunding the customer.
   *  - cancellation (nothing delivered): the whole remaining transfer
   *  - item return: `share` of it (the returned items' part of the seller's earning)
   * Returns the amount reversed. A failed reversal is recorded as money the seller owes.
   */
  async reverse(
    vendorOrderId: string,
    opts: { share?: number; returnRequestId?: string; reason: string },
  ): Promise<number> {
    const t = await this.transferFor(vendorOrderId);
    if (!t || t.status === 'failed' || t.status === 'reversed') return 0;
    const remaining = t.amount - t.amountReversed;
    const amount =
      opts.share === undefined
        ? remaining
        : Math.min(remaining, Math.round(t.amount * Math.min(Math.max(opts.share, 0), 1)));
    if (amount < MIN_TRANSFER) return 0;
    const delivered = await this.hasLedgerOffset(vendorOrderId);
    try {
      const rev = await this.razorpay.reverseTransfer(t.providerTransferId, amount);
      await this.dataSource.transaction(async (m) => {
        await m.query(
          `UPDATE vendor_transfers SET "amountReversed" = "amountReversed" + $2, status = CASE WHEN "amountReversed" + $2 >= amount THEN 'reversed' ELSE 'partially_reversed' END, "updatedAt" = now() WHERE id = $1`,
          [t.id, amount],
        );
        await m.query(
          `INSERT INTO transfer_reversals ("transferId", "providerReversalId", amount, reason, "returnRequestId") VALUES ($1, $2, $3, $4, $5)`,
          [t.id, rev.id, amount, opts.reason, opts.returnRequestId ?? null],
        );
        // After delivery the sale was offset by route_transfer: money back to the marketplace credits it back.
        if (delivered) {
          await this.ledger.post(m, {
            vendorId: t.vendorId,
            type: LedgerEntryType.ROUTE_REVERSAL,
            amount,
            vendorOrderId,
            returnRequestId: opts.returnRequestId ?? null,
            note: `Route transfer reversed (${opts.reason})`,
          });
        }
      });
      return amount;
    } catch (err) {
      this.logger.warn(`Reversal of ${t.providerTransferId} failed: ${describe(err)}`);
      recordIntegrationFailure('route', 'reversal', describe(err), t.providerTransferId ?? undefined);
      // Before delivery nothing was posted for this package, so the seller now owes what they kept.
      // After delivery the return's own debit already leaves the seller owing it.
      if (!delivered) {
        await this.ledger.post(this.dataSource.manager, {
          vendorId: t.vendorId,
          type: LedgerEntryType.ROUTE_RECOVERY,
          amount: -amount,
          vendorOrderId,
          note: 'Route transfer could not be reversed; recovered from future earnings',
        });
      }
      void this.notifications.toStaff({
        type: 'route.reversal_failed',
        title: 'Route reversal failed: amount to recover',
        body: `${describe(err)}. It will be deducted from the seller's next transfers.`,
        link: '/finance?tab=route',
      });
      void this.notifications.toVendor(t.vendorId, {
        type: 'route.recovery',
        title: 'An amount will be deducted from your next payments',
        body: `A refund for order items couldn't be recovered from your Razorpay balance (${(amount / 100).toFixed(2)} INR).`,
        link: '/store/earnings',
      });
      return 0;
    }
  }

  private async hasLedgerOffset(vendorOrderId: string): Promise<boolean> {
    const [row] = (await this.dataSource.query(
      `SELECT 1 FROM vendor_ledger_entries WHERE type = 'route_transfer' AND "vendorOrderId" = $1 LIMIT 1`,
      [vendorOrderId],
    )) as unknown[];
    return Boolean(row);
  }

  private async transferFor(vendorOrderId: string): Promise<TransferRow | null> {
    const [t] = (await this.dataSource.query(
      `SELECT id, "vendorOrderId", "vendorId", "providerTransferId", amount::bigint AS amount, "amountReversed"::bigint AS "amountReversed", status FROM vendor_transfers WHERE "vendorOrderId" = $1`,
      [vendorOrderId],
    )) as Record<string, string>[];
    return t
      ? { ...(t as unknown as TransferRow), amount: Number(t.amount), amountReversed: Number(t.amountReversed) }
      : null;
  }

  // ---------------- webhooks, sweep, sync ----------------

  /** transfer.* and product.route.* events (same Razorpay webhook endpoint as payments). */
  async applyWebhook(event: {
    event: string;
    payload?: Record<string, { entity?: Record<string, unknown> }>;
  }): Promise<boolean> {
    if (event.event.startsWith('transfer.')) {
      const t = event.payload?.transfer?.entity as
        | {
            id?: string;
            status?: string;
            settlement_status?: string;
            error?: { reason?: string | null; description?: string | null };
          }
        | undefined;
      if (!t?.id) return true;
      await this.dataSource.query(
        `UPDATE vendor_transfers SET status = COALESCE($2, status), "settlementStatus" = COALESCE($3, "settlementStatus"), error = $4, "updatedAt" = now() WHERE "providerTransferId" = $1`,
        [
          t.id,
          t.status ?? null,
          t.settlement_status ?? null,
          event.event === 'transfer.failed' ? (t.error?.description ?? t.error?.reason ?? 'failed') : null,
        ],
      );
      if (event.event === 'transfer.failed') {
        void this.notifications.toStaff({
          type: 'route.transfer_failed',
          title: 'A Route transfer failed',
          body: t.error?.description ?? '',
          link: '/finance?tab=route',
        });
      }
      return true;
    }
    if (event.event.startsWith('product.route.')) {
      const p = event.payload?.merchant_product?.entity as { id?: string; activation_status?: string } | undefined;
      if (p?.id && p.activation_status) {
        await this.dataSource.query(
          `UPDATE vendors SET "routeStatus" = $2, "routeUpdatedAt" = now() WHERE "routeProductId" = $1`,
          [p.id, p.activation_status],
        );
      }
      return true;
    }
    return false;
  }

  /** Catches payments whose transfers were missed (webhook lost, Razorpay busy). */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'route-transfer-sweep' })
  async sweep(): Promise<void> {
    if (!this.enabled) return;
    const orders = (await this.dataSource.query(
      `SELECT DISTINCT o.id FROM orders o JOIN vendor_orders vo ON vo."orderId" = o.id JOIN vendors v ON v.id = vo."vendorId"
        WHERE o."paymentMethod" = 'razorpay' AND o."paymentStatus" = 'paid' AND o."placedAt" > now() - interval '3 days'
          AND vo.status NOT IN ('cancelled', 'awaiting_payment') AND v."routeStatus" = $1
          AND NOT EXISTS (SELECT 1 FROM vendor_transfers t WHERE t."vendorOrderId" = vo.id) LIMIT 100`,
      [ROUTE_ACTIVE],
    )) as { id: string }[];
    for (const o of orders)
      await this.ensureTransfers(o.id).catch((err: Error) => this.logger.warn(`Sweep ${o.id}: ${err.message}`));
  }

  /**
   * Daily reconciliation: transfers whose hold has ended are re-read from Razorpay, so "settled"
   * and any reversals made outside this system show up (settlement webhooks don't name the transfer).
   */
  @Cron(CronExpression.EVERY_DAY_AT_6AM, { name: 'route-reconcile' })
  async reconcile(): Promise<void> {
    if (!this.enabled) return;
    const rows = (await this.dataSource.query(
      `SELECT id FROM vendor_transfers WHERE COALESCE("settlementStatus", '') <> 'settled' AND status NOT IN ('failed', 'reversed')
          AND "onHoldUntil" < now() ORDER BY "onHoldUntil" LIMIT 300`,
    )) as { id: string }[];
    for (const r of rows)
      await this.sync(r.id).catch((err: Error) => this.logger.warn(`Reconcile ${r.id}: ${err.message}`));
    if (rows.length) this.logger.log(`Reconciled ${rows.length} Route transfers`);
  }

  /** Reconciliation: re-read one transfer from Razorpay. */
  async sync(transferId: string) {
    const [t] = (await this.dataSource.query(`SELECT "providerTransferId" FROM vendor_transfers WHERE id = $1`, [
      transferId,
    ])) as { providerTransferId: string }[];
    if (!t) throw new NotFoundException('Transfer not found');
    const live = await this.razorpay.fetchTransfer(t.providerTransferId);
    await this.dataSource.query(
      `UPDATE vendor_transfers SET status = $2, "settlementStatus" = $3, "amountReversed" = GREATEST("amountReversed", $4), "updatedAt" = now() WHERE id = $1`,
      [transferId, live.status, live.settlement_status ?? null, Number(live.amount_reversed ?? 0)],
    );
    return { status: live.status, settlementStatus: live.settlement_status, amountReversed: live.amount_reversed };
  }

  async list(query: PaginationQueryDto & { vendorId?: string; status?: string }) {
    const where = ['1=1'];
    const params: unknown[] = [];
    if (query.vendorId) {
      params.push(query.vendorId);
      where.push(`t."vendorId" = $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      where.push(`t.status = $${params.length}`);
    }
    const [{ total }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM vendor_transfers t WHERE ${where.join(' AND ')}`,
      params,
    )) as { total: number }[];
    const items = await this.dataSource.query(
      `SELECT t.id, t."providerTransferId", t.amount::bigint AS amount, t."amountReversed"::bigint AS "amountReversed", t."recoveryDeducted"::bigint AS "recoveryDeducted",
              t.status, t."settlementStatus", t."onHoldUntil", t.error, t."createdAt", vo."vendorOrderNumber", vo.status AS "orderStatus", v."storeName", v.id AS "vendorId"
         FROM vendor_transfers t JOIN vendor_orders vo ON vo.id = t."vendorOrderId" JOIN vendors v ON v.id = t."vendorId"
        WHERE ${where.join(' AND ')} ORDER BY t."createdAt" DESC LIMIT ${Number(query.limit)} OFFSET ${Number(query.skip)}`,
      params,
    );
    return paginate(
      (items as Record<string, unknown>[]).map((r) => ({
        ...r,
        amount: Number(r.amount),
        amountReversed: Number(r.amountReversed),
        recoveryDeducted: Number(r.recoveryDeducted),
      })),
      total,
      query,
    );
  }

  /** Sellers who owe the marketplace (failed reversals not yet recovered). */
  recoveries() {
    return this.dataSource
      .query(
        `SELECT v.id AS "vendorId", v."storeName", -SUM(e.amount)::bigint AS owed
         FROM vendor_ledger_entries e JOIN vendors v ON v.id = e."vendorId"
        GROUP BY v.id HAVING SUM(e.amount) < 0 ORDER BY SUM(e.amount)`,
      )
      .then((rows: { vendorId: string; storeName: string; owed: string }[]) =>
        rows.map((r) => ({ ...r, owed: Number(r.owed) })),
      );
  }

  /** Seller dashboard: totals across their Route transfers. */
  async vendorSummary(vendorId: string) {
    const [row] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(amount - "amountReversed") FILTER (WHERE "settlementStatus" = 'settled'), 0)::bigint AS settled,
              COALESCE(SUM(amount - "amountReversed") FILTER (WHERE COALESCE("settlementStatus", 'on_hold') <> 'settled' AND status NOT IN ('failed', 'reversed')), 0)::bigint AS pending,
              COALESCE(SUM("amountReversed"), 0)::bigint AS reversed,
              COALESCE(SUM("recoveryDeducted"), 0)::bigint AS recovered
         FROM vendor_transfers WHERE "vendorId" = $1`,
      [vendorId],
    )) as Record<string, string>[];
    return {
      ...(await this.vendorRoute(vendorId)),
      settled: Number(row?.settled ?? 0),
      pending: Number(row?.pending ?? 0),
      reversed: Number(row?.reversed ?? 0),
      recovered: Number(row?.recovered ?? 0),
    };
  }
}

const describe = (err: unknown) => {
  const e = err as { error?: { description?: string }; message?: string };
  return e?.error?.description ?? e?.message ?? 'unknown error';
};

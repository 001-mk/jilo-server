import { recordIntegrationFailure } from '../trust/integration-monitor.js';
import { DisputesService } from '../trust/disputes.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, In, LessThan, IsNull } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import {
  OrderStatus,
  PaymentMethod,
  PaymentRecordStatus,
  PaymentStatus,
  RefundStatus,
  VendorOrderStatus,
} from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { WebhookDedupService } from '../infra/webhook-dedup.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { CouponsService } from '../coupons/coupons.service.js';
import type { VerifyPaymentDto } from '../orders/dto/orders.dto.js';
import { OrderItem } from '../orders/entities/order-item.entity.js';
import { OrderStatusHistory } from '../orders/entities/order-status-history.entity.js';
import { Order } from '../orders/entities/order.entity.js';
import { VendorOrder } from '../orders/entities/vendor-order.entity.js';
import { OrderNotifier } from '../orders/order-notifier.service.js';
import { LoyaltyService } from '../loyalty/loyalty.module.js';
import { ReturnRequest } from '../orders/returns/return-request.entity.js';
import { Payment } from './payment.entity.js';
import { RazorpayService, type GatewayPayment } from './razorpay.service.js';
import { RouteService } from './route.service.js';

interface WebhookEvent {
  event: string;
  payload?: {
    payment?: { entity?: GatewayPayment & { error_description?: string } };
    refund?: { entity?: { id: string; payment_id: string; status: string; amount: number } };
  };
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly appName: string;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly razorpay: RazorpayService,
    private readonly products: ProductsService,
    private readonly coupons: CouponsService,
    private readonly notifier: OrderNotifier,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly dedup: WebhookDedupService,
    config: ConfigService<AppConfig, true>,
    private readonly loyalty: LoyaltyService,
    private readonly route: RouteService,
    private readonly disputes: DisputesService,
  ) {
    this.appName = config.get('appName', { infer: true });
  }

  get onlineEnabled(): boolean {
    return this.razorpay.enabled;
  }

  /** Opens a Razorpay order for the server-computed total and returns what Razorpay Checkout needs. */
  async startPayment(order: Order) {
    const gateway = await this.razorpay.createOrder(order.grandTotal, order.currency, order.orderNumber, {
      orderId: order.id,
      orderNumber: order.orderNumber,
    });
    await this.dataSource.getRepository(Payment).insert({
      orderId: order.id,
      provider: 'razorpay',
      providerOrderId: gateway.id,
      amount: gateway.amount,
      currency: gateway.currency,
    });
    return this.checkoutPayload(order, gateway.id);
  }

  /** Lets the customer retry payment for an order still awaiting it. */
  async resumePayment(user: AuthUser, orderId: string) {
    const order = await this.dataSource.getRepository(Order).findOneBy({ id: orderId, userId: user.id });
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== OrderStatus.PENDING_PAYMENT || !order.paymentDueAt || order.paymentDueAt < new Date()) {
      throw new BadRequestException('This order is not awaiting payment');
    }
    const payment = await this.dataSource.getRepository(Payment).findOne({
      where: { orderId, status: In([PaymentRecordStatus.CREATED, PaymentRecordStatus.FAILED]) },
      order: { createdAt: 'DESC' },
    });
    if (!payment) throw new BadRequestException('This order is not awaiting payment');
    return this.checkoutPayload(order, payment.providerOrderId);
  }

  /** Called by the client after Razorpay Checkout succeeds. */
  async verifyFromClient(user: AuthUser, dto: VerifyPaymentDto, req: Request) {
    const payment = await this.dataSource
      .getRepository(Payment)
      .findOne({ where: { providerOrderId: dto.razorpayOrderId }, relations: { order: true } });
    if (!payment || payment.order.userId !== user.id) throw new NotFoundException('Payment not found');

    if (!this.razorpay.verifyPaymentSignature(dto.razorpayOrderId, dto.razorpayPaymentId, dto.razorpaySignature)) {
      this.audit.record({ action: 'payment.bad_signature', entityType: 'order', entityId: payment.orderId, req });
      throw new ForbiddenException('Payment verification failed');
    }

    // The signature proves the ids belong together; the gateway confirms amount and status.
    const gateway = await this.razorpay.fetchPayment(dto.razorpayPaymentId);
    const outcome = await this.markPaid(payment, gateway, 'client');
    if (outcome === 'mismatch') throw new BadRequestException('Payment could not be confirmed');
    const order = await this.dataSource.getRepository(Order).findOneByOrFail({ id: payment.orderId });
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      paymentStatus: order.paymentStatus,
    };
  }

  /**
   * Razorpay webhook. Signature over the raw body; each event id is processed once.
   * Events: payment.captured, payment.failed, refund.processed, refund.failed.
   */
  async handleWebhook(rawBody: Buffer | undefined, signature: string | undefined, eventId?: string) {
    if (!rawBody || !signature || !this.razorpay.verifyWebhookSignature(rawBody, signature)) {
      throw new ForbiddenException('Invalid webhook signature');
    }
    const event = JSON.parse(rawBody.toString('utf8')) as WebhookEvent;
    await this.dedup.once('razorpay', eventId, event.event, () => this.applyWebhook(event));
    return { received: true };
  }

  private async applyWebhook(event: WebhookEvent): Promise<void> {
    if (await this.route.applyWebhook(event as Parameters<RouteService['applyWebhook']>[0])) return;
    if (await this.disputes.applyWebhook(event as Parameters<DisputesService['applyWebhook']>[0])) return;
    if (event.event.startsWith('refund.')) {
      const refund = event.payload?.refund?.entity;
      if (!refund?.id) return;
      const status =
        event.event === 'refund.processed'
          ? RefundStatus.PROCESSED
          : event.event === 'refund.failed'
            ? RefundStatus.FAILED
            : null;
      if (status) {
        await this.dataSource
          .getRepository(VendorOrder)
          .update({ refundReference: refund.id }, { refundStatus: status });
        await this.dataSource
          .getRepository(ReturnRequest)
          .update({ refundReference: refund.id }, { refundStatus: status });
      }
      return;
    }

    const entity = event.payload?.payment?.entity;
    if (!entity?.order_id) return;
    const repo = this.dataSource.getRepository(Payment);
    const payment = await repo.findOneBy({ providerOrderId: entity.order_id });
    if (!payment) return;

    if (event.event === 'payment.captured') {
      await this.markPaid(payment, entity, 'webhook');
    } else if (event.event === 'payment.failed') {
      await repo.update(
        { id: payment.id, status: PaymentRecordStatus.CREATED },
        { status: PaymentRecordStatus.FAILED, failureReason: entity.error_description?.slice(0, 255) ?? 'failed' },
      );
    }
  }

  /**
   * Idempotent: the conditional update on the payment row lets exactly one caller
   * (client verify, webhook or reconciliation) move the order forward.
   */
  async markPaid(
    payment: Payment,
    gateway: GatewayPayment,
    source: string,
  ): Promise<'paid' | 'duplicate' | 'late' | 'mismatch'> {
    const matches =
      gateway.order_id === payment.providerOrderId &&
      gateway.amount === payment.amount &&
      gateway.currency === payment.currency &&
      (gateway.status === 'captured' || gateway.status === 'authorized');
    if (!matches) {
      this.logger.warn(`Payment mismatch for ${payment.providerOrderId} via ${source}: ${JSON.stringify(gateway)}`);
      recordIntegrationFailure(
        'razorpay',
        'amount_mismatch',
        `${source}: ${gateway.amount} ${gateway.currency} ${gateway.status}`,
        payment.providerOrderId,
      );
      return 'mismatch';
    }

    const outcome = await this.dataSource.transaction(async (manager) => {
      const updated = await manager.update(
        Payment,
        { id: payment.id, status: In([PaymentRecordStatus.CREATED, PaymentRecordStatus.FAILED]) },
        {
          status: PaymentRecordStatus.CAPTURED,
          providerPaymentId: gateway.id,
          capturedAt: new Date(),
          failureReason: null,
          ...(typeof gateway.fee === 'number' ? { fee: gateway.fee, feeTax: gateway.tax ?? null } : {}),
        },
      );
      if (!updated.affected) {
        // A *different* payment for an order that is already paid = the customer paid twice
        // (two tabs, a retry). Remember it once; it is refunded after this transaction.
        const [current] = (await manager.query(`SELECT "providerPaymentId" FROM payments WHERE id = $1`, [payment.id])) as { providerPaymentId: string | null }[];
        if (current?.providerPaymentId && current.providerPaymentId !== gateway.id && gateway.status === 'captured') {
          await manager.query(
            `INSERT INTO duplicate_payments ("providerPaymentId", "orderId", amount) VALUES ($1, $2, $3) ON CONFLICT ("providerPaymentId") DO NOTHING`,
            [gateway.id, payment.orderId, gateway.amount],
          );
          return 'second' as const;
        }
        // Usually the client verify won the race; the webhook still carries the fee.
        if (typeof gateway.fee === 'number') {
          await manager.update(
            Payment,
            { id: payment.id, fee: IsNull() },
            { fee: gateway.fee, feeTax: gateway.tax ?? null },
          );
        }
        return 'duplicate' as const;
      }

      const order = await manager.findOne(Order, {
        where: { id: payment.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!order || order.status !== OrderStatus.PENDING_PAYMENT) return 'late' as const;

      await manager.update(Order, order.id, {
        status: OrderStatus.PLACED,
        paymentStatus: PaymentStatus.PAID,
        placedAt: new Date(),
        paymentDueAt: null,
      });
      const waiting = await manager.findBy(VendorOrder, {
        orderId: order.id,
        status: VendorOrderStatus.AWAITING_PAYMENT,
      });
      await manager.update(
        VendorOrder,
        { orderId: order.id, status: VendorOrderStatus.AWAITING_PAYMENT },
        { status: VendorOrderStatus.PENDING },
      );
      await manager.insert(
        OrderStatusHistory,
        waiting.map((vo) => ({
          vendorOrderId: vo.id,
          fromStatus: VendorOrderStatus.AWAITING_PAYMENT,
          toStatus: VendorOrderStatus.PENDING,
          note: `Payment received (${source})`,
          changedById: null,
          changedByRole: 'system',
        })),
      );
      return 'paid' as const;
    });

    // Route: transfer each connected seller's share once the money is captured (idempotent; a sweep retries).
    if (outcome === 'second') {
      await this.refundDuplicatePayment(payment, gateway);
      return 'duplicate';
    }
    if ((outcome === 'paid' || outcome === 'duplicate') && gateway.status === 'captured') {
      void this.route
        .ensureTransfers(payment.orderId)
        .catch((err: Error) => this.logger.warn(`Route transfers deferred: ${err.message}`));
    }
    if (outcome === 'paid') {
      this.audit.record({
        action: 'payment.captured',
        entityType: 'order',
        entityId: payment.orderId,
        metadata: { source },
      });
      this.notifier.orderPlaced(payment.orderId);
    } else if (outcome === 'late') {
      // Paid after the order had already expired: give the money back automatically.
      await this.refundLatePayment(payment, gateway);
    }
    return outcome;
  }

  /** Cancels an order that never got paid and puts its stock and coupon back. */
  async abandonOrder(orderId: string, reason: string): Promise<boolean> {
    const abandoned = await this.dataSource.transaction(async (manager) => {
      const updated = await manager.update(
        Order,
        { id: orderId, status: OrderStatus.PENDING_PAYMENT },
        {
          status: OrderStatus.CANCELLED,
          cancelledAt: new Date(),
          paymentDueAt: null,
          paymentStatus: PaymentStatus.FAILED,
        },
      );
      if (!updated.affected) return null;

      const vendorOrders = await manager.findBy(VendorOrder, { orderId });
      await manager.update(
        VendorOrder,
        { orderId },
        { status: VendorOrderStatus.CANCELLED, cancelledAt: new Date(), cancelReason: reason },
      );
      await manager.insert(
        OrderStatusHistory,
        vendorOrders.map((vo) => ({
          vendorOrderId: vo.id,
          fromStatus: vo.status,
          toStatus: VendorOrderStatus.CANCELLED,
          note: reason,
          changedById: null,
          changedByRole: 'system',
        })),
      );
      await this.coupons.release(manager, orderId);
      await this.loyalty.refundRedemption(manager, orderId);
      const items = await manager.findBy(OrderItem, { vendorOrderId: In(vendorOrders.map((vo) => vo.id)) });
      await this.products.releaseStock(
        manager,
        items.map((i) => ({ variantId: i.variantId, productId: i.productId, quantity: i.quantity })),
        { reason: 'unpaid', ref: orderId },
      );
      return true;
    });
    if (!abandoned) return false;

    this.audit.record({ action: 'order.abandoned', entityType: 'order', entityId: orderId, metadata: { reason } });
    return true;
  }

  /** Refunds what the customer paid for one vendor's part of an order (online payments only). */
  async refundVendorOrder(vendorOrderId: string): Promise<void> {
    const repo = this.dataSource.getRepository(VendorOrder);
    const vo = await repo.findOne({ where: { id: vendorOrderId }, relations: { order: true } });
    if (!vo) return;
    const { order } = vo;
    if (
      order.paymentMethod !== PaymentMethod.RAZORPAY ||
      ![PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED].includes(order.paymentStatus) ||
      [RefundStatus.PENDING, RefundStatus.PROCESSED].includes(vo.refundStatus) ||
      vo.total - vo.refundAmount <= 0
    ) {
      return;
    }
    // Item returns may already have refunded part of this package; only send what is left.
    const amount = vo.total - vo.refundAmount;
    // That remainder includes any item cancellation whose own refund failed: never refund those twice.
    await this.dataSource.query(
      `UPDATE item_cancellations SET "refundStatus" = 'superseded', "updatedAt" = now()
       WHERE "vendorOrderId" = $1 AND "refundStatus" = 'failed'`,
      [vo.id],
    );

    const payment = await this.dataSource
      .getRepository(Payment)
      .findOneBy({ orderId: order.id, status: PaymentRecordStatus.CAPTURED });
    if (!payment?.providerPaymentId) return;

    // Take the seller's Route share back first (it is still on hold before delivery).
    await this.route.reverse(vo.id, { reason: 'cancelled' });

    try {
      const refund = await this.razorpay.refund(payment.providerPaymentId, amount, {
        vendorOrderNumber: vo.vendorOrderNumber,
      });
      await repo.update(vo.id, {
        refundStatus: refund.status === 'processed' ? RefundStatus.PROCESSED : RefundStatus.PENDING,
        refundAmount: vo.total,
        refundReference: refund.id,
      });
    } catch (err) {
      this.logger.error(`Refund failed for ${vo.vendorOrderNumber}: ${(err as Error).message}`);
      recordIntegrationFailure('razorpay', 'refund', err, vo.vendorOrderNumber);
      await repo.update(vo.id, { refundStatus: RefundStatus.FAILED });
      return;
    }

    const all = await repo.findBy({ orderId: order.id });
    const refunded = all.reduce((sum, v) => sum + (v.id === vo.id ? vo.total : v.refundAmount), 0);
    await this.dataSource.getRepository(Order).update(order.id, {
      paymentStatus: refunded >= order.grandTotal ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
    });
    this.audit.record({
      action: 'payment.refunded',
      entityType: 'vendor_order',
      entityId: vo.id,
      metadata: { amount },
    });
  }

  /**
   * Refund units cancelled before shipping (OrdersService.cancelItems), and take the seller's share of
   * the Route transfer back first. Cash on delivery: nothing was paid, so nothing to refund. Safe to
   * call again: only a cancellation in "none" or "failed" is attempted.
   */
  async refundItemCancellation(cancellationId: string): Promise<RefundStatus | 'superseded'> {
    const [c] = (await this.dataSource.query(
      `SELECT id, "vendorOrderId", amount::bigint AS amount, "earningShare"::float AS "earningShare", "refundStatus"
       FROM item_cancellations WHERE id = $1`,
      [cancellationId],
    )) as { id: string; vendorOrderId: string; amount: string; earningShare: number; refundStatus: string }[];
    if (!c) throw new NotFoundException('Cancellation not found');
    if (!['none', 'failed'].includes(c.refundStatus)) return c.refundStatus as RefundStatus;
    const vo = await this.dataSource.getRepository(VendorOrder).findOne({ where: { id: c.vendorOrderId }, relations: { order: true } });
    if (!vo) return RefundStatus.NONE;
    if (vo.status === VendorOrderStatus.CANCELLED || vo.status === VendorOrderStatus.RETURNED) {
      // The package-level refund covered it.
      await this.dataSource.query(`UPDATE item_cancellations SET "refundStatus" = 'superseded', "updatedAt" = now() WHERE id = $1`, [c.id]);
      return 'superseded';
    }
    const { order } = vo;
    const paid =
      order.paymentMethod === PaymentMethod.RAZORPAY &&
      [PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED].includes(order.paymentStatus);
    // The seller's share comes back whether or not the customer paid online (Route only exists for online).
    if (paid && c.refundStatus === 'none') await this.route.reverse(vo.id, { share: c.earningShare, reason: 'item_cancelled' });
    if (!paid) return RefundStatus.NONE;
    const amount = Math.min(Number(c.amount), vo.total - vo.refundAmount);
    const payment = await this.dataSource
      .getRepository(Payment)
      .findOneBy({ orderId: order.id, status: PaymentRecordStatus.CAPTURED });
    if (!payment?.providerPaymentId || amount <= 0) return RefundStatus.NONE;
    try {
      const refund = await this.razorpay.refund(payment.providerPaymentId, amount, {
        vendorOrderNumber: vo.vendorOrderNumber,
        itemCancellation: c.id,
      });
      const status = refund.status === 'processed' ? RefundStatus.PROCESSED : RefundStatus.PENDING;
      await this.dataSource.query(
        `UPDATE item_cancellations SET "refundStatus" = $2, "refundReference" = $3, "updatedAt" = now() WHERE id = $1`,
        [c.id, status, refund.id],
      );
      await this.recordRefunded(vo.id, amount);
      this.audit.record({ action: 'payment.item_cancel_refunded', entityType: 'vendor_order', entityId: vo.id, metadata: { amount, cancellationId: c.id } });
      return status;
    } catch (err) {
      this.logger.error(`Refund failed for item cancellation on ${vo.vendorOrderNumber}: ${(err as Error).message}`);
      recordIntegrationFailure('razorpay', 'item_cancel_refund', err, vo.vendorOrderNumber);
      await this.dataSource.query(`UPDATE item_cancellations SET "refundStatus" = 'failed', "updatedAt" = now() WHERE id = $1`, [c.id]);
      return RefundStatus.FAILED;
    }
  }

  /**
   * Refund the items of an accepted return to the original online payment. Cash-on-delivery
   * returns are refunded by hand (bank/UPI) and recorded with markReturnRefunded instead.
   * Returns the status to store on the return request.
   */
  async refundReturn(returnRequestId: string): Promise<RefundStatus> {
    const returns = this.dataSource.getRepository(ReturnRequest);
    const rr = await returns.findOne({ where: { id: returnRequestId }, relations: { vendorOrder: { order: true } } });
    if (!rr) return RefundStatus.NONE;
    if ([RefundStatus.PENDING, RefundStatus.PROCESSED].includes(rr.refundStatus)) return rr.refundStatus;
    const vo = rr.vendorOrder;
    const { order } = vo;
    if (
      order.paymentMethod !== PaymentMethod.RAZORPAY ||
      ![PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED].includes(order.paymentStatus)
    ) {
      return RefundStatus.NONE; // manual refund needed
    }
    const amount = Math.min(rr.refundAmount, vo.total - vo.refundAmount);
    const payment = await this.dataSource
      .getRepository(Payment)
      .findOneBy({ orderId: order.id, status: PaymentRecordStatus.CAPTURED });
    if (!payment?.providerPaymentId || amount <= 0) return RefundStatus.NONE;

    try {
      const refund = await this.razorpay.refund(payment.providerPaymentId, amount, {
        returnNumber: rr.returnNumber,
        vendorOrderNumber: vo.vendorOrderNumber,
      });
      const status = refund.status === 'processed' ? RefundStatus.PROCESSED : RefundStatus.PENDING;
      await returns.update(rr.id, { refundStatus: status, refundReference: refund.id });
      await this.recordRefunded(vo.id, amount);
      this.audit.record({
        action: 'payment.return_refunded',
        entityType: 'return_request',
        entityId: rr.id,
        metadata: { amount },
      });
      return status;
    } catch (err) {
      this.logger.error(`Refund failed for return ${rr.returnNumber}: ${(err as Error).message}`);
      recordIntegrationFailure('razorpay', 'return_refund', err, rr.returnNumber);
      await returns.update(rr.id, { refundStatus: RefundStatus.FAILED });
      return RefundStatus.FAILED;
    }
  }

  /** Adds to a package's refunded total and keeps the order's payment status in step. */
  async recordRefunded(vendorOrderId: string, amount: number): Promise<void> {
    const repo = this.dataSource.getRepository(VendorOrder);
    await repo.increment({ id: vendorOrderId }, 'refundAmount', amount);
    const vo = await repo.findOneByOrFail({ id: vendorOrderId });
    const order = await this.dataSource.getRepository(Order).findOneByOrFail({ id: vo.orderId });
    const all = await repo.findBy({ orderId: order.id });
    const refunded = all.reduce((sum, v) => sum + v.refundAmount, 0);
    if (order.paymentStatus === PaymentStatus.PAID || order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED) {
      await this.dataSource.getRepository(Order).update(order.id, {
        paymentStatus: refunded >= order.grandTotal ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED,
      });
    }
  }

  /** Every minute: cancel online orders whose payment window passed, after checking the gateway once more. */
  @Cron(CronExpression.EVERY_MINUTE, { name: 'expire-unpaid-orders' })
  async expireUnpaidOrders(): Promise<void> {
    const overdue = await this.dataSource.getRepository(Order).find({
      where: { status: OrderStatus.PENDING_PAYMENT, paymentDueAt: LessThan(new Date()) },
      take: 50,
      order: { paymentDueAt: 'ASC' },
    });
    for (const order of overdue) {
      try {
        if (await this.reconcile(order.id)) continue;
        await this.abandonOrder(order.id, 'Payment not completed in time');
      } catch (err) {
        this.logger.error(`Could not expire order ${order.orderNumber}: ${(err as Error).message}`);
      }
    }
  }

  /** Recovers a payment whose webhook was missed. Returns true if the order turned out to be paid. */
  private async reconcile(orderId: string): Promise<boolean> {
    if (!this.razorpay.enabled) return false;
    const payments = await this.dataSource.getRepository(Payment).findBy({ orderId });
    for (const payment of payments) {
      const captured = await this.razorpay.fetchCapturedPayment(payment.providerOrderId);
      if (captured && (await this.markPaid(payment, captured, 'reconcile')) === 'paid') return true;
    }
    return false;
  }

  /** Refunds a second payment for an already-paid order, exactly once (row locked, refund id stored). */
  private async refundDuplicatePayment(payment: Payment, gateway: GatewayPayment): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const [row] = (await manager.query(`SELECT "refundId" FROM duplicate_payments WHERE "providerPaymentId" = $1 FOR UPDATE`, [gateway.id])) as { refundId: string | null }[];
      if (!row || row.refundId) return;
      try {
        const refund = await this.razorpay.refund(gateway.id, gateway.amount, { reason: 'duplicate_payment' });
        await manager.query(`UPDATE duplicate_payments SET "refundId" = $2, "refundedAt" = now() WHERE "providerPaymentId" = $1`, [gateway.id, refund.id]);
        this.audit.record({ action: 'payment.duplicate_refunded', entityType: 'order', entityId: payment.orderId, metadata: { paymentId: gateway.id, amount: gateway.amount } });
        void this.notifications.toStaff({ type: 'payment.duplicate', title: 'Duplicate payment refunded', body: `Order paid twice; ${gateway.id} refunded automatically.`, link: `/transactions` });
      } catch (err) {
        await manager.query(`UPDATE duplicate_payments SET error = $2 WHERE "providerPaymentId" = $1`, [gateway.id, (err as Error).message.slice(0, 300)]);
        recordIntegrationFailure('razorpay', 'duplicate_payment_refund', err, gateway.id);
        void this.notifications.toStaff({ type: 'payment.duplicate', title: 'Duplicate payment NOT refunded', body: `${gateway.id} for order ${payment.orderId}: refund it manually in Razorpay.`, link: `/transactions` });
      }
    });
  }

  private async refundLatePayment(payment: Payment, gateway: GatewayPayment): Promise<void> {
    try {
      await this.razorpay.refund(gateway.id, payment.amount, { reason: 'order_expired_before_payment' });
      await this.dataSource.getRepository(Order).update(payment.orderId, { paymentStatus: PaymentStatus.REFUNDED });
      this.audit.record({ action: 'payment.late_refunded', entityType: 'order', entityId: payment.orderId });
    } catch (err) {
      this.logger.error(`LATE PAYMENT NOT REFUNDED for order ${payment.orderId}: ${(err as Error).message}`);
      recordIntegrationFailure('razorpay', 'late_payment_refund', err, payment.orderId);
    }
  }

  private checkoutPayload(order: Order, providerOrderId: string) {
    return {
      provider: 'razorpay' as const,
      keyId: this.razorpay.keyId,
      razorpayOrderId: providerOrderId,
      amount: order.grandTotal,
      currency: order.currency,
      name: this.appName,
      description: `Order ${order.orderNumber}`,
      prefill: { email: order.contactEmail },
      expiresAt: order.paymentDueAt,
    };
  }
}

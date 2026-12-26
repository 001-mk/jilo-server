import { toAddressSnapshot, type Address } from '../addresses/address.entity.js';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, In, type FindOptionsWhere } from 'typeorm';
import { OrderStatus, RefundStatus, VendorOrderStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate } from '../../common/utils/pagination.js';
import { likeTerm } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { ProductsService } from '../catalog/products.service.js';
import { CouponsService } from '../coupons/coupons.service.js';
import { LedgerService } from '../finance/ledger.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import type {
  AdminOrderQueryDto,
  CancelOrderDto,
  OrderQueryDto,
  UpdateVendorOrderStatusDto,
  VendorOrderQueryDto,
} from './dto/orders.dto.js';
import { OrderItem } from './entities/order-item.entity.js';
import { OrderStatusHistory } from './entities/order-status-history.entity.js';
import { Order } from './entities/order.entity.js';
import { VendorOrder } from './entities/vendor-order.entity.js';
import { Payment } from '../payments/payment.entity.js';
import { OrderNotifier } from './order-notifier.service.js';
import { RouteService } from '../payments/route.service.js';
import { LoyaltyService } from '../loyalty/loyalty.module.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { InvoicesService } from './invoices/invoices.service.js';
import { HOLD_AT, REVIEW_AT, shouldHold } from '../../common/risk.js';
import { randomInt, timingSafeEqual } from 'node:crypto';
import { SHIPPED_STATES, canTransition, courierPath, deriveOrderStatus, type StatusActor } from './order-status.js';
import { planItemCancellation, type CancelPlan } from './item-cancel.js';

export interface CancelItemsInput {
  items: { orderItemId: string; quantity: number }[];
  reason: string;
}

interface StatusChange {
  status: VendorOrderStatus;
  note?: string;
  carrier?: string;
  trackingNumber?: string;
  /** Local delivery: the code the customer gives the rider. */
  deliveryOtp?: string;
}

/** Unreviewed high-risk cash-on-delivery orders are hidden from sellers (common/risk.ts). */
const NOT_HELD = `NOT (o."paymentMethod" = 'cod' AND o."riskScore" >= ${HOLD_AT} AND o."riskReviewedAt" IS NULL)`;

/** Fields of a vendor order that a customer may see (no commission / earnings). */
const customerVendorOrderView = (vo: VendorOrder) => ({
  id: vo.id,
  vendorOrderNumber: vo.vendorOrderNumber,
  vendorId: vo.vendorId,
  storeName: vo.vendor?.storeName,
  status: vo.status,
  subtotal: vo.subtotal,
  discount: vo.platformDiscount + vo.vendorDiscount,
  taxTotal: vo.taxTotal,
  shippingTotal: vo.shippingTotal,
  // What the package costs now: units cancelled before shipping are taken off.
  total: vo.total - (vo.cancelledAmount ?? 0),
  cancelledAmount: vo.cancelledAmount ?? 0,
  carrier: vo.carrier,
  trackingNumber: vo.trackingNumber,
  deliveredAt: vo.deliveredAt,
  cancelledAt: vo.cancelledAt,
  refundStatus: vo.refundStatus,
  items: vo.items,
});

@Injectable()
export class OrdersService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly products: ProductsService,
    private readonly coupons: CouponsService,
    private readonly payments: PaymentsService,
    private readonly notifier: OrderNotifier,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
    private readonly notifications: NotificationsService,
    private readonly loyalty: LoyaltyService,
    private readonly route: RouteService,
  ) {}

  // ---------------- customer ----------------

  async customerList(userId: string, query: OrderQueryDto) {
    const where: FindOptionsWhere<Order> = { userId };
    if (query.status) where.status = query.status;
    const [orders, total] = await this.dataSource.getRepository(Order).findAndCount({
      where,
      relations: { vendorOrders: { items: true, vendor: true } },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(
      orders.map((o) => this.customerView(o)),
      total,
      query,
    );
  }

  async customerGet(userId: string, orderId: string) {
    const order = await this.dataSource.getRepository(Order).findOne({
      where: { id: orderId, userId },
      relations: { vendorOrders: { items: true, vendor: true } },
    });
    if (!order) throw new NotFoundException('Order not found');
    const history = await this.history(order.vendorOrders.map((vo) => vo.id));
    // Only the customer ever sees the delivery code (it is select: false everywhere else).
    const otps = (await this.dataSource.query(
      `SELECT id, "deliveryOtp" FROM vendor_orders WHERE "orderId" = $1 AND "deliveryMode" = 'local' AND "deliveryOtp" IS NOT NULL AND status IN ('shipped', 'out_for_delivery')`,
      [order.id],
    )) as { id: string; deliveryOtp: string }[];
    const view = this.customerView(order);
    return { ...view, deliveryCodes: Object.fromEntries(otps.map((o) => [o.id, o.deliveryOtp])), history };
  }

  /**
   * The customer moves the delivery to another of their saved addresses, while nothing has been
   * shipped or booked with a courier yet. Local-only packages must still be inside the seller's area.
   */
  async customerChangeAddress(user: AuthUser, orderId: string, addressId: string, req: Request) {
    const order = await this.dataSource.getRepository(Order).findOne({ where: { id: orderId, userId: user.id }, relations: { vendorOrders: { vendor: true } } });
    if (!order) throw new NotFoundException('Order not found');
    const [address] = (await this.dataSource.query(`SELECT * FROM addresses WHERE id = $1 AND "userId" = $2`, [addressId, user.id])) as Address[];
    if (!address) throw new NotFoundException('Address not found');
    const open = order.vendorOrders.filter((vo) => vo.status !== VendorOrderStatus.CANCELLED);
    const tooLate = open.filter((vo) => ![VendorOrderStatus.AWAITING_PAYMENT, VendorOrderStatus.PENDING, VendorOrderStatus.CONFIRMED, VendorOrderStatus.PROCESSING].includes(vo.status));
    if (!open.length || tooLate.length) throw new BadRequestException('The address can only be changed before your order is shipped');
    const [{ booked }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS booked FROM shipments WHERE "vendorOrderId" = ANY($1) AND status <> 'cancelled'`, [open.map((v) => v.id)])) as { booked: number }[];
    if (booked) throw new BadRequestException('A courier is already booked. Contact support to change the address.');
    for (const vo of open.filter((v) => v.deliveryMode === 'local')) {
      if (!vo.vendor.localPincodes.includes(address.postalCode.trim())) {
        throw new BadRequestException(`${vo.vendor.storeName} delivers this package only in its local area: choose an address there`);
      }
    }
    await this.dataSource.transaction(async (m) => {
      await m.update(Order, order.id, { shippingAddress: toAddressSnapshot(address) });
      for (const vo of open) {
        await m.insert(OrderStatusHistory, { vendorOrderId: vo.id, fromStatus: vo.status, toStatus: vo.status, note: `Delivery address changed to ${address.city} ${address.postalCode}`, changedById: user.id, changedByRole: 'customer' });
      }
    });
    for (const vo of open) {
      void this.notifications.toUser(vo.vendor.ownerId, { type: 'order.address_changed', title: `New delivery address for ${vo.vendorOrderNumber}`, body: `${address.city} ${address.postalCode}. Check it before packing.`, link: `/orders?id=${vo.id}` });
    }
    this.audit.record({ action: 'order.address_changed', entityType: 'order', entityId: order.id, req });
    return this.customerGet(user.id, order.id);
  }

  async customerCancel(user: AuthUser, orderId: string, dto: CancelOrderDto, req: Request) {
    const order = await this.dataSource.getRepository(Order).findOne({
      where: { id: orderId, userId: user.id },
      relations: { vendorOrders: true },
    });
    if (!order) throw new NotFoundException('Order not found');

    const targets = order.vendorOrders.filter(
      (vo) =>
        (!dto.vendorOrderId || vo.id === dto.vendorOrderId) &&
        canTransition('customer', vo.status, VendorOrderStatus.CANCELLED),
    );
    if (!targets.length) {
      throw new BadRequestException('Nothing in this order can be cancelled any more. Contact support for a return.');
    }
    for (const vo of targets) {
      await this.changeStatus(vo.id, { status: VendorOrderStatus.CANCELLED, note: dto.reason }, user, 'customer', req);
    }
    return this.customerGet(user.id, orderId);
  }

  // ---------------- vendor ----------------

  async vendorList(vendorId: string, query: VendorOrderQueryDto) {
    const qb = this.dataSource
      .getRepository(VendorOrder)
      .createQueryBuilder('vo')
      .leftJoinAndSelect('vo.order', 'o')
      .leftJoinAndSelect('vo.items', 'items')
      .where('vo.vendorId = :vendorId', { vendorId })
      .andWhere(NOT_HELD)
      .orderBy('vo.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit);
    if (query.status) qb.andWhere('vo.status = :status', { status: query.status });
    if (query.search) {
      qb.andWhere('(vo.vendorOrderNumber ILIKE :term OR o.orderNumber ILIKE :term)', { term: likeTerm(query.search) });
    }
    const [items, total] = await qb.getManyAndCount();
    return paginate(
      items.map((vo) => this.vendorView(vo)),
      total,
      query,
    );
  }

  async vendorGet(vendorId: string, id: string) {
    const vo = await this.dataSource.getRepository(VendorOrder).findOne({
      where: { id, vendorId },
      relations: { order: true, items: true },
    });
    if (!vo || (shouldHold(vo.order.riskScore, vo.order.paymentMethod) && !vo.order.riskReviewedAt)) {
      throw new NotFoundException('Order not found');
    }
    return { ...this.vendorView(vo), history: await this.history([vo.id]) };
  }

  async vendorUpdateStatus(
    vendorId: string,
    actor: AuthUser,
    id: string,
    dto: UpdateVendorOrderStatusDto,
    req: Request,
  ) {
    const [owned] = (await this.dataSource.query(
      `SELECT vo.id FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE vo.id = $1 AND vo."vendorId" = $2 AND ${NOT_HELD}`,
      [id, vendorId],
    )) as { id: string }[];
    if (!owned) throw new NotFoundException('Order not found');
    await this.changeStatus(id, dto, actor, 'vendor', req);
    return this.vendorGet(vendorId, id);
  }

  // ---------------- cancelling some items of a package ----------------

  /** Customer: cancel units of one of their packages before it is packed. */
  async customerCancelItems(user: AuthUser, vendorOrderId: string, dto: CancelItemsInput, req: Request) {
    const [owned] = (await this.dataSource.query(
      `SELECT vo.id FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE vo.id = $1 AND o."userId" = $2`,
      [vendorOrderId, user.id],
    )) as { id: string }[];
    if (!owned) throw new NotFoundException('Order not found');
    return this.cancelItems(vendorOrderId, dto, user, 'customer', req);
  }

  /** Seller: e.g. one item is out of stock; the rest of the package still ships. */
  async vendorCancelItems(vendorId: string, actor: AuthUser, vendorOrderId: string, dto: CancelItemsInput, req: Request) {
    const [owned] = (await this.dataSource.query(
      `SELECT vo.id FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE vo.id = $1 AND vo."vendorId" = $2 AND ${NOT_HELD}`,
      [vendorOrderId, vendorId],
    )) as { id: string }[];
    if (!owned) throw new NotFoundException('Order not found');
    return this.cancelItems(vendorOrderId, dto, actor, 'vendor', req);
  }

  adminCancelItems(actor: AuthUser, vendorOrderId: string, dto: CancelItemsInput, req: Request) {
    return this.cancelItems(vendorOrderId, dto, actor, 'admin', req);
  }

  /**
   * Cancels some units of a package before a courier shipment exists (see item-cancel.ts for the money
   * model). Stock, line and package totals change in one locked transaction; the refund and the seller
   * transfer reversal run after commit and can be retried. Cancelling every unit is a normal cancellation.
   */
  private async cancelItems(vendorOrderId: string, dto: CancelItemsInput, actor: AuthUser, as: StatusActor, req: Request) {
    const reason = dto.reason.trim();
    const result = await this.dataSource.transaction(async (manager) => {
      const vo = await manager.findOne(VendorOrder, { where: { id: vendorOrderId }, lock: { mode: 'pessimistic_write' } });
      if (!vo) throw new NotFoundException('Order not found');
      if (vo.replacementForReturnId) throw new BadRequestException('A replacement package cannot be partly cancelled');
      // Same permission as cancelling the whole package, and only before packing for customers.
      if (!canTransition(as, vo.status, VendorOrderStatus.CANCELLED)) {
        throw new BadRequestException(
          as === 'customer'
            ? 'This package is already being packed. Contact support, or return the item after delivery.'
            : `Items can't be cancelled once a package is ${vo.status.replace(/_/g, ' ')}`,
        );
      }
      // Once a courier shipment is booked it carries the item list and the cash-on-delivery amount.
      const [shipment] = (await manager.query(
        `SELECT 1 FROM shipments WHERE "vendorOrderId" = $1 AND status NOT IN ('cancelled', 'failed') LIMIT 1`,
        [vo.id],
      )) as unknown[];
      if (shipment) throw new BadRequestException('Cancel the courier booking first: its item list and amount would be wrong');

      const items = await manager.findBy(OrderItem, { vendorOrderId: vo.id });
      let plan: CancelPlan;
      try {
        plan = planItemCancellation(
          items.map((i) => ({ id: i.id, quantity: i.quantity, unitPrice: i.unitPrice, lineTotal: i.lineTotal, taxAmount: i.taxAmount, discountAmount: i.discountAmount, commissionAmount: i.commissionAmount })),
          vo,
          dto.items,
        );
      } catch (err) {
        throw new BadRequestException((err as Error).message);
      }
      if (plan.everything) return { everything: true as const };

      for (const line of plan.lines) {
        const cut = plan.cuts.find((c) => c.orderItemId === line.id)!;
        await manager.query(
          `UPDATE order_items SET quantity = $2, "lineTotal" = $3, "taxAmount" = $4, "discountAmount" = $5,
             "commissionAmount" = $6, "cancelledQuantity" = "cancelledQuantity" + $7 WHERE id = $1`,
          [line.id, line.quantity, line.lineTotal, line.taxAmount, line.discountAmount, line.commissionAmount, cut.quantity],
        );
      }
      await manager.update(VendorOrder, vo.id, {
        subtotal: plan.pkg.subtotal,
        platformDiscount: plan.pkg.platformDiscount,
        vendorDiscount: plan.pkg.vendorDiscount,
        taxTotal: plan.pkg.taxTotal,
        commissionAmount: plan.pkg.commissionAmount,
        commissionRate: plan.pkg.commissionRate,
        vendorEarning: plan.pkg.vendorEarning,
        cancelledAmount: vo.cancelledAmount + plan.amount,
      });

      // The transfer reversal is a share of the ORIGINAL transfer, so measure against the earning before
      // any earlier item cancellation on this package.
      const [prev] = (await manager.query(
        `SELECT COALESCE(SUM("earningCut"), 0)::bigint AS cut FROM item_cancellations WHERE "vendorOrderId" = $1`,
        [vo.id],
      )) as { cut: string }[];
      const originalEarning = vo.vendorEarning + Number(prev?.cut ?? 0);
      const share = originalEarning > 0 ? Math.min(1, plan.earningCut / originalEarning) : 0;

      const byId = new Map(items.map((i) => [i.id, i]));
      const lines = plan.cuts.map((c) => ({ ...c, productName: byId.get(c.orderItemId)!.productName, variantTitle: byId.get(c.orderItemId)!.variantTitle }));
      const [row] = (await manager.query(
        `INSERT INTO item_cancellations ("vendorOrderId", items, amount, "earningCut", "earningShare", reason, "actorRole", "createdById")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [vo.id, JSON.stringify(lines), plan.amount, plan.earningCut, share.toFixed(6), reason.slice(0, 300), as, actor.id],
      )) as { id: string }[];

      // Stock goes back now, in the same transaction.
      await this.products.releaseStock(
        manager,
        plan.cuts.map((c) => ({ variantId: byId.get(c.orderItemId)!.variantId, productId: byId.get(c.orderItemId)!.productId, quantity: c.quantity })),
        { reason: 'cancelled', ref: vo.vendorOrderNumber },
      );
      const summary = lines.map((l) => `${l.quantity} × ${l.productName}`).join(', ');
      await manager.insert(OrderStatusHistory, {
        vendorOrderId: vo.id,
        fromStatus: vo.status,
        toStatus: vo.status,
        note: `Items cancelled: ${summary}. ${reason}`.slice(0, 500),
        changedById: actor.id,
        changedByRole: as,
      });
      return { everything: false as const, vo, cancellationId: row!.id, amount: plan.amount, summary };
    });

    if (result.everything) {
      // Nothing would be left: cancel the package the normal way (refund, stock, coupon, hooks).
      await this.changeStatus(vendorOrderId, { status: VendorOrderStatus.CANCELLED, note: reason }, actor, as, req);
      return { cancelledPackage: true, refundStatus: null };
    }
    const refundStatus = await this.payments.refundItemCancellation(result.cancellationId);
    this.audit.record({
      action: 'order.items_cancelled',
      entityType: 'vendor_order',
      entityId: result.vo.id,
      metadata: { by: actor.id, as, amount: result.amount, items: result.summary },
      req,
    });
    const order = await this.dataSource.getRepository(Order).findOneBy({ id: result.vo.orderId });
    if (order) this.notifier.itemsCancelled(order, result.vo.vendorOrderNumber, result.summary, result.amount);
    if (as !== 'vendor') {
      const [owner] = (await this.dataSource.query(`SELECT "ownerId" FROM vendors WHERE id = $1`, [result.vo.vendorId])) as { ownerId: string }[];
      if (owner) void this.notifications.toUser(owner.ownerId, { type: 'order.items_cancelled', title: `Items cancelled in ${result.vo.vendorOrderNumber}`, body: `${result.summary}. Don't pack them.`, link: `/orders?id=${result.vo.id}` });
    }
    return { cancelledPackage: false, cancellationId: result.cancellationId, amount: result.amount, refundStatus };
  }

  /** Staff: retry a failed refund for cancelled items. */
  async retryItemCancellationRefund(cancellationId: string) {
    return { refundStatus: await this.payments.refundItemCancellation(cancellationId) };
  }

  /** Cancellations recorded on a package, for the order drawers and the customer's order page. */
  async itemCancellations(vendorOrderId: string) {
    return (await this.dataSource.query(
      `SELECT id, items, amount::bigint AS amount, "refundStatus", reason, "actorRole", "createdAt"
       FROM item_cancellations WHERE "vendorOrderId" = $1 ORDER BY "createdAt"`,
      [vendorOrderId],
    )) as { id: string; items: unknown; amount: string; refundStatus: string; reason: string; actorRole: string; createdAt: Date }[];
  }

  // ---------------- admin ----------------

  async adminList(query: AdminOrderQueryDto) {
    const qb = this.dataSource
      .getRepository(Order)
      .createQueryBuilder('o')
      .leftJoinAndSelect('o.vendorOrders', 'vo')
      .leftJoin('vo.vendor', 'v')
      .addSelect(['v.id', 'v.storeName'])
      .skip(query.skip)
      .take(query.limit);
    if (query.sort === 'oldest') qb.orderBy('o.createdAt', 'ASC');
    else if (query.sort === 'total_desc') qb.orderBy('o.grandTotal', 'DESC').addOrderBy('o.createdAt', 'DESC');
    else if (query.sort === 'total_asc') qb.orderBy('o.grandTotal', 'ASC').addOrderBy('o.createdAt', 'DESC');
    else qb.orderBy('o.createdAt', 'DESC');
    if (query.paymentMethod) qb.andWhere('o.paymentMethod = :pm', { pm: query.paymentMethod });
    if (query.from) qb.andWhere('o.createdAt >= :from', { from: new Date(query.from) });
    if (query.to) qb.andWhere('o.createdAt < :to', { to: new Date(query.to) });
    if (query.attention === 'stale') {
      qb.andWhere(
        `EXISTS (SELECT 1 FROM vendor_orders x WHERE x."orderId" = o.id AND x.status IN ('pending', 'confirmed') AND x."createdAt" < now() - interval '48 hours')`,
      );
    } else if (query.attention === 'risk') {
      qb.andWhere(`o."riskScore" >= :review AND o."riskReviewedAt" IS NULL`, { review: REVIEW_AT });
    } else if (query.attention === 'held') {
      qb.andWhere(`o."paymentMethod" = 'cod' AND o."riskScore" >= :hold AND o."riskReviewedAt" IS NULL`, {
        hold: HOLD_AT,
      });
    } else if (query.attention === 'refund_failed') {
      qb.andWhere(`EXISTS (SELECT 1 FROM vendor_orders x WHERE x."orderId" = o.id AND x."refundStatus" = 'failed')`);
    }
    if (query.status) qb.andWhere('o.status = :status', { status: query.status });
    if (query.paymentStatus) qb.andWhere('o.paymentStatus = :ps', { ps: query.paymentStatus });
    if (query.userId) qb.andWhere('o.userId = :userId', { userId: query.userId });
    if (query.vendorId) {
      qb.andWhere('EXISTS (SELECT 1 FROM vendor_orders x WHERE x."orderId" = o.id AND x."vendorId" = :vendorId)', {
        vendorId: query.vendorId,
      });
    }
    if (query.search) {
      qb.andWhere('(o.orderNumber ILIKE :term OR o.contactEmail ILIKE :term)', { term: likeTerm(query.search) });
    }
    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query);
  }

  async adminGet(id: string) {
    const order = await this.dataSource.getRepository(Order).findOne({
      where: { id },
      relations: { vendorOrders: { items: true, vendor: true }, user: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    const [history, payments, customerOrders] = await Promise.all([
      this.history(order.vendorOrders.map((vo) => vo.id)),
      this.dataSource.getRepository(Payment).find({ where: { orderId: id }, order: { createdAt: 'DESC' } }),
      this.dataSource.getRepository(Order).countBy({ userId: order.userId }),
    ]);
    return { ...order, history, payments, customerOrders };
  }

  /** Counts and headline numbers for the admin orders page. Amounts in minor units. */
  async adminStats() {
    const [byStatus, money, mix, attention] = (await Promise.all([
      this.dataSource.query(`SELECT status, COUNT(*)::int AS count FROM orders GROUP BY status`),
      this.dataSource.query(`SELECT
          COUNT(*) FILTER (WHERE "createdAt" >= date_trunc('day', now()) AND status NOT IN ('pending_payment', 'cancelled'))::int AS "todayCount",
          COALESCE(SUM("grandTotal") FILTER (WHERE "createdAt" >= date_trunc('day', now()) AND status NOT IN ('pending_payment', 'cancelled')), 0)::bigint AS "todayGmv",
          COUNT(*) FILTER (WHERE "createdAt" >= now() - interval '7 days' AND status NOT IN ('pending_payment', 'cancelled'))::int AS "weekCount",
          COALESCE(SUM("grandTotal") FILTER (WHERE "createdAt" >= now() - interval '7 days' AND status NOT IN ('pending_payment', 'cancelled')), 0)::bigint AS "weekGmv"
        FROM orders`),
      this.dataSource.query(`SELECT "paymentMethod" AS method, COUNT(*)::int AS count FROM orders
        WHERE "createdAt" >= now() - interval '30 days' AND status NOT IN ('pending_payment', 'cancelled') GROUP BY "paymentMethod"`),
      this.dataSource.query(`SELECT
          COUNT(DISTINCT x."orderId") FILTER (WHERE x.status IN ('pending', 'confirmed') AND x."createdAt" < now() - interval '48 hours')::int AS stale,
          COUNT(DISTINCT x."orderId") FILTER (WHERE x."refundStatus" = 'failed')::int AS "refundFailed"
        FROM vendor_orders x`),
    ])) as [
      { status: string; count: number }[],
      Record<string, string | number>[],
      { method: string; count: number }[],
      Record<string, number>[],
    ];
    const counts: Record<string, number> = {
      total: 0,
      pending_payment: 0,
      placed: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
    };
    for (const r of byStatus) {
      counts[r.status] = Number(r.count);
      counts.total += Number(r.count);
    }
    const m = money[0] ?? {};
    return {
      byStatus: counts,
      today: { count: Number(m.todayCount ?? 0), gmv: Number(m.todayGmv ?? 0) },
      last7Days: { count: Number(m.weekCount ?? 0), gmv: Number(m.weekGmv ?? 0) },
      paymentMix30Days: Object.fromEntries(mix.map((r) => [r.method, Number(r.count)])) as Record<string, number>,
      attention: { stale: Number(attention[0]?.stale ?? 0), refundFailed: Number(attention[0]?.refundFailed ?? 0) },
    };
  }

  /** Seller-side counts by status, plus how many orders still need shipping. */
  async vendorStats(vendorId: string) {
    const rows = (await this.dataSource.query(
      `SELECT vo.status, COUNT(*)::int AS count FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId"
        WHERE vo."vendorId" = $1 AND vo.status <> 'awaiting_payment' AND ${NOT_HELD} GROUP BY vo.status`,
      [vendorId],
    )) as { status: string; count: number }[];
    const byStatus = Object.fromEntries(rows.map((r) => [r.status, Number(r.count)])) as Record<string, number>;
    const total = rows.reduce((n, r) => n + Number(r.count), 0);
    const toShip = (byStatus.pending ?? 0) + (byStatus.confirmed ?? 0) + (byStatus.processing ?? 0);
    return { byStatus, total, toShip };
  }

  async adminUpdateStatus(actor: AuthUser, vendorOrderId: string, dto: UpdateVendorOrderStatusDto, req: Request) {
    await this.changeStatus(vendorOrderId, dto, actor, 'admin', req);
    return this.dataSource
      .getRepository(VendorOrder)
      .findOneOrFail({ where: { id: vendorOrderId }, relations: { items: true } });
  }

  /** Staff decision on a risky order: release it to the sellers, or cancel what can still be cancelled. */
  async reviewRisk(
    actor: AuthUser,
    orderId: string,
    decision: 'approve' | 'cancel',
    note: string | undefined,
    req: Request,
  ) {
    const order = await this.dataSource
      .getRepository(Order)
      .findOne({ where: { id: orderId }, relations: { vendorOrders: { vendor: true } } });
    if (!order) throw new NotFoundException('Order not found');
    if (order.riskReviewedAt) throw new BadRequestException('This order was already reviewed');
    if (decision === 'cancel' && (!note || note.trim().length < 5)) {
      throw new BadRequestException('Explain why the order is cancelled (the customer sees it)');
    }
    const wasHeld = shouldHold(order.riskScore, order.paymentMethod);
    await this.dataSource
      .getRepository(Order)
      .update(order.id, { riskReviewedAt: new Date(), riskReviewedById: actor.id });
    if (decision === 'cancel' && note) {
      for (const vo of order.vendorOrders.filter(
        (v) => !SHIPPED_STATES.has(v.status) && v.status !== VendorOrderStatus.CANCELLED,
      )) {
        await this.changeStatus(vo.id, { status: VendorOrderStatus.CANCELLED, note }, actor, 'admin', req);
      }
    } else if (wasHeld) {
      this.notifier.notifySellers(order);
    }
    this.audit.record({
      action: `order.risk_${decision}`,
      entityType: 'order',
      entityId: order.id,
      metadata: { score: order.riskScore, note },
      req,
    });
    return this.adminGet(order.id);
  }

  async adminRetryRefund(vendorOrderId: string) {
    const vo = await this.dataSource.getRepository(VendorOrder).findOneBy({ id: vendorOrderId });
    if (!vo) throw new NotFoundException('Order not found');
    if (
      ![VendorOrderStatus.CANCELLED, VendorOrderStatus.RETURNED].includes(vo.status) ||
      vo.refundStatus !== RefundStatus.FAILED
    ) {
      throw new BadRequestException('Only failed refunds of cancelled or returned orders can be retried');
    }
    await this.payments.refundVendorOrder(vo.id);
    return this.dataSource.getRepository(VendorOrder).findOneByOrFail({ id: vendorOrderId });
  }

  // ---------------- core ----------------

  /**
   * The single place vendor-order status changes happen. The row is locked so two
   * actors cannot apply conflicting transitions at once.
   */
  private readonly logger = new Logger(OrdersService.name);
  private readonly cancelHooks: ((vendorOrderId: string) => Promise<void>)[] = [];

  /** Lets other modules (e.g. shipping) react to a vendor order being cancelled without an import cycle. */
  onVendorOrderCancelled(hook: (vendorOrderId: string) => Promise<void>): void {
    this.cancelHooks.push(hook);
  }

  /**
   * Applies a courier tracking update, walking through each legal intermediate status
   * (e.g. processing → shipped → out_for_delivery → delivered). Returns false if not applicable.
   */
  async applyCourierStatus(vendorOrderId: string, target: VendorOrderStatus, note: string): Promise<boolean> {
    const vo = await this.dataSource.getRepository(VendorOrder).findOneBy({ id: vendorOrderId });
    if (!vo || vo.status === target) return false;
    const steps = courierPath(vo.status, target);
    if (!steps.length) return false;
    for (const status of steps) {
      await this.changeStatus(vendorOrderId, { status, note }, null, 'courier');
    }
    return true;
  }

  private async changeStatus(
    vendorOrderId: string,
    change: StatusChange,
    actor: AuthUser | null,
    as: StatusActor,
    req?: Request,
  ) {
    const result = await this.dataSource.transaction(async (manager) => {
      const vo = await manager.findOne(VendorOrder, {
        where: { id: vendorOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!vo) throw new NotFoundException('Order not found');
      const from = vo.status;
      if (!canTransition(as, from, change.status)) {
        throw new ForbiddenException(`Cannot change order from "${from}" to "${change.status}"`);
      }

      const now = new Date();
      // Local delivery proof: a code goes to the customer when the rider leaves; the seller must enter it
      // to mark the package delivered. Staff can confirm without it, with a written reason.
      let deliveryOtp: string | undefined;
      let deliveryProof: string | undefined;
      if (vo.deliveryMode === 'local') {
        const outForDelivery = [VendorOrderStatus.SHIPPED, VendorOrderStatus.OUT_FOR_DELIVERY];
        if (outForDelivery.includes(change.status) && !outForDelivery.includes(from)) {
          deliveryOtp = String(randomInt(0, 1_000_000)).padStart(6, '0');
        }
        if (change.status === VendorOrderStatus.DELIVERED) {
          const [row] = (await manager.query(`SELECT "deliveryOtp" FROM vendor_orders WHERE id = $1`, [vo.id])) as {
            deliveryOtp: string | null;
          }[];
          const expected = row?.deliveryOtp ?? '';
          const given = change.deliveryOtp ?? '';
          const ok =
            expected.length === 6 && given.length === 6 && timingSafeEqual(Buffer.from(expected), Buffer.from(given));
          if (ok) deliveryProof = 'otp';
          else if (as === 'admin' && (change.note?.trim().length ?? 0) >= 5) deliveryProof = 'override';
          else if (as === 'admin')
            throw new BadRequestException(
              "Enter the customer's delivery code, or a note explaining why it was delivered without it",
            );
          else
            throw new BadRequestException(
              given ? 'That delivery code is wrong' : 'Ask the customer for their 6-digit delivery code',
            );
        }
      } else if (change.status === VendorOrderStatus.DELIVERED) {
        deliveryProof = as === 'courier' || as === 'system' ? 'courier' : as;
      }
      await manager.update(VendorOrder, vo.id, {
        ...(deliveryOtp ? { deliveryOtp } : {}),
        ...(deliveryProof ? { deliveryProof, deliveryOtp: null } : {}),
        status: change.status,
        ...(change.carrier !== undefined ? { carrier: change.carrier } : {}),
        ...(change.trackingNumber !== undefined ? { trackingNumber: change.trackingNumber } : {}),
        ...(change.status === VendorOrderStatus.DELIVERED ? { deliveredAt: now } : {}),
        ...(change.status === VendorOrderStatus.CANCELLED
          ? { cancelledAt: now, cancelReason: change.note ?? null }
          : {}),
      });
      await manager.insert(OrderStatusHistory, {
        vendorOrderId: vo.id,
        fromStatus: from,
        toStatus: change.status,
        note: change.note ?? null,
        changedById: actor?.id ?? null,
        changedByRole: as,
      });

      const order = await manager.findOneOrFail(Order, {
        where: { id: vo.orderId },
        lock: { mode: 'pessimistic_write' },
      });
      const siblings = await manager.findBy(VendorOrder, { orderId: order.id });
      const statuses = siblings.map((s) => (s.id === vo.id ? change.status : s.status));
      const orderStatus = deriveOrderStatus(statuses);
      await manager.update(Order, order.id, {
        status: orderStatus,
        ...(orderStatus === OrderStatus.CANCELLED ? { cancelledAt: now } : {}),
      });

      // Whole order cancelled before anything shipped → the customer gets the coupon use back.
      if (orderStatus === OrderStatus.CANCELLED) {
        await this.coupons.release(manager, order.id);
        await this.loyalty.refundRedemption(manager, order.id);
      }

      // Cancelled before it left the seller → stock goes back, in the same transaction.
      if (change.status === VendorOrderStatus.CANCELLED && !SHIPPED_STATES.has(from)) {
        const items = await manager.findBy(OrderItem, { vendorOrderId: vo.id });
        await this.products.releaseStock(
          manager,
          items.map((i) => ({ variantId: i.variantId, productId: i.productId, quantity: i.quantity })),
          { reason: 'cancelled', ref: vo.vendorOrderNumber },
        );
      }

      // Money: delivery credits the vendor's earning (held for the return window);
      // a return after delivery takes it back. Same transaction as the status change.
      if (change.status === VendorOrderStatus.DELIVERED) await this.ledger.creditSale(manager, vo, now);
      if (change.status === VendorOrderStatus.RETURNED) await this.ledger.reverseSale(manager, vo);
      return { vo, order, from, deliveryOtp };
    });

    // Side effects only after commit.
    if (change.status === VendorOrderStatus.CANCELLED || change.status === VendorOrderStatus.RETURNED) {
      await this.payments.refundVendorOrder(result.vo.id);
    }
    if (change.status === VendorOrderStatus.CANCELLED) {
      for (const hook of this.cancelHooks) {
        await hook(result.vo.id).catch((err: Error) => this.logger.error(`Cancel hook failed: ${err.message}`));
      }
    }
    this.notifier.statusChanged(result.order.contactEmail, result.vo.vendorOrderNumber, change.status, {
      phone: result.order.shippingAddress?.phone,
      orderId: result.order.id,
      carrier: change.carrier ?? result.vo.carrier,
      tracking: change.trackingNumber ?? result.vo.trackingNumber,
    });
    if (change.status === VendorOrderStatus.DELIVERED) {
      await this.loyalty.onDelivered(result.vo);
      await this.route.scheduleRelease(result.vo.id, new Date());
    }
    if (change.status === VendorOrderStatus.RETURNED)
      await this.loyalty.reverseForReturn(result.vo.id, result.vo.total, `vo-${result.vo.id}`);
    // The GST invoice is issued when the goods leave the seller.
    // A ₹0 replacement package carries no sale, so no invoice (the original one still applies).
    if (
      SHIPPED_STATES.has(change.status) &&
      change.status !== VendorOrderStatus.RETURNED &&
      !result.vo.replacementForReturnId
    ) {
      await this.invoices
        .issueInvoice(result.vo.id)
        .catch((err: Error) => this.logger.warn(`Invoice not issued: ${err.message}`));
    }
    void this.notifications.toUser(result.order.userId, {
      type: `order.${change.status}`,
      title: `Order ${result.vo.vendorOrderNumber}: ${change.status.replace(/_/g, ' ')}`,
      body: result.deliveryOtp
        ? `Your delivery code is ${result.deliveryOtp}. Give it to the rider only when you receive the package.${change.note ? ` ${change.note}` : ''}`
        : (change.note ?? ''),
      link: `/my-profile/my-order/order-details?id=${result.order.id}`,
    });
    this.audit.record({
      action: 'order.status_changed',
      entityType: 'vendor_order',
      entityId: result.vo.id,
      metadata: { from: result.from, to: change.status, as },
      req,
    });
  }

  private history(vendorOrderIds: string[]) {
    if (!vendorOrderIds.length) return Promise.resolve([]);
    return this.dataSource.getRepository(OrderStatusHistory).find({
      where: { vendorOrderId: In(vendorOrderIds) },
      order: { createdAt: 'ASC' },
      select: {
        id: true,
        vendorOrderId: true,
        fromStatus: true,
        toStatus: true,
        note: true,
        changedByRole: true,
        createdAt: true,
      },
    });
  }

  private customerView(order: Order) {
    const { vendorOrders, ...rest } = order;
    return { ...rest, vendorOrders: vendorOrders.map(customerVendorOrderView) };
  }

  /** What a seller sees: their own part, the shipping address, never the customer's account data. */
  private vendorView(vo: VendorOrder) {
    const { order, ...rest } = vo;
    return {
      ...rest,
      orderNumber: order.orderNumber,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      shippingAddress: order.shippingAddress,
      notes: order.notes,
      placedAt: order.placedAt,
    };
  }
}

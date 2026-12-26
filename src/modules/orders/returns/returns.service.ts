import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, ILike, In, LessThan } from 'typeorm';
import type { AppConfig } from '../../../config/configuration.js';
import { RefundStatus, VendorOrderStatus } from '../../../common/enums.js';
import {
  RETURN_REASONS,
  restocks,
  returnDeadline,
  settle,
  suggestedResponsibility,
  type ItemCondition,
} from '../../../common/returns-policy.js';
import type { AuthUser } from '../../../common/types.js';
import { paginate } from '../../../common/utils/pagination.js';
import { AuditService } from '../../audit/audit.service.js';
import { CategoriesService } from '../../catalog/categories.service.js';
import { Product } from '../../catalog/entities/product.entity.js';
import { ProductsService } from '../../catalog/products.service.js';
import { LedgerService } from '../../finance/ledger.service.js';
import { LedgerEntryType } from '../../finance/ledger-entry.entity.js';
import { NotificationsService } from '../../notifications/notifications.module.js';
import { PaymentsService } from '../../payments/payments.service.js';
import { StorageService } from '../../uploads/storage.service.js';
import { OrderItem } from '../entities/order-item.entity.js';
import { Order } from '../entities/order.entity.js';
import { VendorOrder } from '../entities/vendor-order.entity.js';
import { RouteService } from '../../payments/route.service.js';
import { LoyaltyService } from '../../loyalty/loyalty.module.js';
import { InvoicesService } from '../invoices/invoices.service.js';
import { ReturnRequest, ReturnStatus, type ReturnLine } from './return-request.entity.js';
import type { CreateReturnDto, DecideReturnDto, ReturnQueryDto } from './returns.dto.js';

/** Requests that still count against an item's returnable quantity. */
const LIVE = [ReturnStatus.REQUESTED, ReturnStatus.APPROVED, ReturnStatus.RECEIVED];

export const RETURN_REASON_LABELS: Record<string, string> = {
  defective: 'Defective or not working',
  damaged: 'Arrived damaged',
  wrong_item: 'Wrong item received',
  expired: 'Expired or near expiry',
  missing_item: 'Item missing from package',
  not_as_described: 'Not as described',
  quality: 'Quality not as expected',
  size_fit: "Size or fit isn't right",
  no_longer_needed: 'Changed my mind',
  other: 'Other',
};

type Actor = 'customer' | 'vendor' | 'admin';

/**
 * Customer returns, item by item. Flow: requested → approved → received (refund + ledger), or
 * requested → rejected (customer may escalate to an admin), or cancelled by the customer.
 * The window is set per category (inherited from the parent, else RETURN_WINDOW_DAYS).
 */
@Injectable()
export class ReturnsService {
  private readonly logger = new Logger(ReturnsService.name);
  private readonly defaultWindowHours: number;
  private readonly autoApproveHours: number;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly categories: CategoriesService,
    private readonly products: ProductsService,
    private readonly ledger: LedgerService,
    private readonly payments: PaymentsService,
    private readonly storage: StorageService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly invoices: InvoicesService,
    private readonly loyalty: LoyaltyService,
    private readonly route: RouteService,
    config: ConfigService<AppConfig, true>,
  ) {
    const commerce = config.get('commerce', { infer: true });
    this.defaultWindowHours = commerce.returnWindowDays * 24;
    this.autoApproveHours = commerce.returnAutoApproveHours;
  }

  private get returns() {
    return this.dataSource.getRepository(ReturnRequest);
  }

  // ---------------- customer ----------------

  /** Per delivered package: which items can still be returned, how many, until when, why and how. */
  async eligibility(userId: string, orderId: string) {
    const order = await this.dataSource.getRepository(Order).findOne({
      where: { id: orderId, userId },
      relations: { vendorOrders: { items: true, vendor: true } },
    });
    if (!order) throw new NotFoundException('Order not found');
    const items = order.vendorOrders.flatMap((vo) => vo.items);
    const policies = await this.policiesFor(items.map((i) => i.productId));
    const used = await this.returnedQuantities(order.vendorOrders.map((vo) => vo.id));
    const now = Date.now();
    return order.vendorOrders
      .filter((vo) => !vo.replacementForReturnId || vo.status === VendorOrderStatus.DELIVERED)
      .map((vo) => ({
        vendorOrderId: vo.id,
        vendorOrderNumber: vo.vendorOrderNumber,
        storeName: vo.vendor?.storeName ?? '',
        status: vo.status,
        deliveredAt: vo.deliveredAt,
        items: vo.items.map((item) => {
          const policy = policies.get(item.productId) ?? {
            hours: this.defaultWindowHours,
            reasons: null,
            allowReplacement: true,
          };
          const until = returnDeadline(vo.deliveredAt, policy.hours);
          const remaining = item.quantity - (used.get(item.id) ?? 0);
          const open = vo.status === VendorOrderStatus.DELIVERED && until !== null && until.getTime() >= now;
          return {
            orderItemId: item.id,
            productName: item.productName,
            variantTitle: item.variantTitle,
            imageUrl: item.imageUrl,
            quantity: item.quantity,
            returnableQuantity: open ? Math.max(0, remaining) : 0,
            returnWindowHours: policy.hours,
            returnWindowDays: Math.round((policy.hours / 24) * 10) / 10,
            returnableUntil: until,
            allowedReasons: policy.reasons ?? [...RETURN_REASONS],
            allowReplacement: policy.allowReplacement,
            reason:
              policy.hours === 0
                ? 'Not returnable'
                : vo.status !== VendorOrderStatus.DELIVERED
                  ? 'Returns open after delivery'
                  : !open
                    ? 'Return window closed'
                    : remaining <= 0
                      ? 'Already returned'
                      : null,
          };
        }),
      }));
  }

  async create(user: AuthUser, orderId: string, dto: CreateReturnDto) {
    if (dto.images?.length) this.storage.assertOwnUrls(dto.images);
    const eligible = await this.eligibility(user.id, orderId);
    const pkg = eligible.find((p) => p.vendorOrderId === dto.vendorOrderId);
    if (!pkg) throw new NotFoundException('Package not found in this order');

    const requested = new Map<string, number>();
    for (const line of dto.items)
      requested.set(line.orderItemId, (requested.get(line.orderItemId) ?? 0) + line.quantity);
    for (const [itemId, qty] of requested) {
      const item = pkg.items.find((i) => i.orderItemId === itemId);
      if (!item) throw new BadRequestException('An item is not part of this package');
      if (qty > item.returnableQuantity) {
        throw new BadRequestException(
          `“${item.productName}” can't be returned${item.reason ? `: ${item.reason.toLowerCase()}` : ` in that quantity`}`,
        );
      }
    }

    // Category policy: allowed reasons (e.g. vegetables: quality/damage only) and replacement.
    const chosen = pkg.items.filter((i) => requested.has(i.orderItemId));
    for (const item of chosen) {
      if (!item.allowedReasons.includes(dto.reason)) {
        throw new BadRequestException(
          `“${item.productName}” can only be returned for: ${item.allowedReasons.map((r) => RETURN_REASON_LABELS[r] ?? r).join(', ')}`,
        );
      }
      if (dto.resolution === 'replacement' && !item.allowReplacement) {
        throw new BadRequestException(`“${item.productName}” can't be replaced; choose a refund`);
      }
    }

    const saved = await this.dataSource.transaction(async (manager) => {
      const vo = await manager.findOneOrFail(VendorOrder, {
        where: { id: dto.vendorOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      // Re-check under the package lock: two requests sent at once must not return the same unit twice.
      const live = await manager.find(ReturnRequest, {
        where: { vendorOrderId: vo.id, status: In(LIVE) },
        select: { id: true, items: true },
      });
      const orderItems = await manager.findBy(OrderItem, { id: In([...requested.keys()]) });
      for (const item of orderItems) {
        const used = live
          .flatMap((r) => r.items)
          .filter((l) => l.orderItemId === item.id)
          .reduce((n, l) => n + l.quantity, 0);
        if (requested.get(item.id)! + used > item.quantity)
          throw new BadRequestException(`“${item.productName}” has already been returned`);
      }
      const lines: ReturnLine[] = orderItems.map((item) => {
        const quantity = requested.get(item.id)!;
        return {
          orderItemId: item.id,
          productId: item.productId,
          variantId: item.variantId,
          productName: item.productName,
          variantTitle: item.variantTitle,
          imageUrl: item.imageUrl,
          quantity,
          amount: Math.round((item.lineTotal * quantity) / item.quantity),
        };
      });
      const count = await manager.countBy(ReturnRequest, { vendorOrderId: vo.id });
      return manager.save(
        manager.create(ReturnRequest, {
          returnNumber: `R-${vo.vendorOrderNumber}-${count + 1}`,
          vendorOrderId: vo.id,
          orderId,
          userId: user.id,
          vendorId: vo.vendorId,
          reason: dto.reason,
          comment: dto.comment ?? '',
          images: dto.images ?? [],
          items: lines,
          grossAmount: lines.reduce((sum, l) => sum + l.amount, 0),
          refundAmount: lines.reduce((sum, l) => sum + l.amount, 0),
          resolution: dto.resolution ?? 'refund',
          responsibility: suggestedResponsibility(dto.reason),
        }),
      );
    });

    void this.notifications.toVendor(saved.vendorId, {
      type: 'return.requested',
      title: `Return requested: ${saved.returnNumber}`,
      body: `${RETURN_REASON_LABELS[saved.reason]} · ${saved.items.length} item${saved.items.length === 1 ? '' : 's'}. Please approve or reject within ${Math.round(this.autoApproveHours / 24) || 1} days.`,
      link: `/returns?id=${saved.id}`,
    });
    this.audit.record({ action: 'return.requested', entityType: 'return_request', entityId: saved.id });
    return saved;
  }

  async listMine(userId: string, query: ReturnQueryDto) {
    return this.page({ userId, ...(query.status ? { status: query.status } : {}) }, query);
  }

  async cancel(userId: string, id: string) {
    const rr = await this.load(id);
    if (rr.userId !== userId) throw new NotFoundException('Return not found');
    if (rr.status !== ReturnStatus.REQUESTED)
      throw new BadRequestException('Only a return that is still waiting can be cancelled');
    await this.returns.update(rr.id, { status: ReturnStatus.CANCELLED });
    return this.get(id);
  }

  /** Customer disagrees with a rejection: an admin takes a final look. */
  async escalate(userId: string, id: string, note: string) {
    const rr = await this.load(id);
    if (rr.userId !== userId) throw new NotFoundException('Return not found');
    if (rr.status !== ReturnStatus.REJECTED || rr.escalated)
      throw new BadRequestException('Only a rejected return can be escalated, once');
    await this.returns.update(rr.id, { escalated: true, escalationNote: note });
    void this.notifications.toStaff({
      type: 'return.escalated',
      title: `Return dispute: ${rr.returnNumber}`,
      body: note,
      link: `/returns?id=${rr.id}`,
    });
    return this.get(id);
  }

  // ---------------- seller & admin ----------------

  vendorList(vendorId: string, query: ReturnQueryDto) {
    return this.page({ vendorId, ...(query.status ? { status: query.status } : {}) }, query);
  }

  adminList(query: ReturnQueryDto) {
    return this.page(
      {
        ...(query.status ? { status: query.status } : {}),
        ...(query.escalated ? { escalated: query.escalated === 'true' } : {}),
      },
      query,
    );
  }

  async stats(vendorId?: string) {
    const [row] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'requested')::int AS requested,
              COUNT(*) FILTER (WHERE status = 'approved')::int AS approved,
              COUNT(*) FILTER (WHERE status = 'rejected' AND escalated)::int AS escalated,
              COUNT(*) FILTER (WHERE status = 'received' AND "refundStatus" IN ('none', 'failed') AND resolution = 'refund' AND "refundAmount" > 0)::int AS "refundDue",
              COUNT(*) FILTER (WHERE status IN ('requested', 'approved') AND responsibility = 'pending')::int AS "needsResponsibility",
              COUNT(*) FILTER (WHERE status = 'approved' AND "pickupRequired" AND "pickupStatus" IN ('pending', 'failed'))::int AS "pickupPending",
              (SELECT COUNT(*)::int FROM courier_claims c JOIN return_requests r2 ON r2.id = c."returnRequestId"
                WHERE c.status IN ('open', 'submitted') AND ($1::uuid IS NULL OR r2."vendorId" = $1)) AS "openClaims"
         FROM return_requests WHERE ($1::uuid IS NULL OR "vendorId" = $1)`,
      [vendorId ?? null],
    )) as Record<string, number>[];
    return {
      autoApproveHours: this.autoApproveHours,
      requested: 0,
      approved: 0,
      escalated: 0,
      refundDue: 0,
      needsResponsibility: 0,
      pickupPending: 0,
      openClaims: 0,
      ...row,
    };
  }

  async decide(as: Actor, id: string, dto: DecideReturnDto, actor: AuthUser, vendorId?: string) {
    const rr = await this.load(id);
    if (as === 'vendor' && rr.vendorId !== vendorId) throw new NotFoundException('Return not found');
    // Who pays, penalties and deductions are marketplace decisions; sellers only approve, reject and receive.
    const terms = as === 'admin' ? this.terms(rr, dto) : {};

    if (dto.action === 'approve') {
      const allowed = rr.status === ReturnStatus.REQUESTED || (as === 'admin' && rr.status === ReturnStatus.REJECTED);
      if (!allowed) throw new BadRequestException('This return cannot be approved now');
      if ((terms.responsibility ?? rr.responsibility) === 'customer')
        throw new BadRequestException('A customer-caused return should be rejected, not approved');
      const replacement = rr.resolution === 'replacement' ? await this.createReplacement(rr) : null;
      await this.returns.update(rr.id, {
        ...terms,
        status: ReturnStatus.APPROVED,
        decidedAt: new Date(),
        decisionNote: dto.note ?? null,
        ...(dto.pickupRequired !== undefined
          ? { pickupRequired: dto.pickupRequired, pickupStatus: dto.pickupRequired ? 'pending' : 'not_required' }
          : {}),
        ...(replacement ? { replacementVendorOrderId: replacement } : {}),
      });
      void this.notifications.toUser(rr.userId, {
        type: 'return.approved',
        title: `Return ${rr.returnNumber} approved`,
        body:
          dto.note ||
          (rr.resolution === 'replacement' ? 'A replacement is being prepared. ' : '') +
            (dto.pickupRequired === false
              ? 'You can keep or dispose of the item; no pickup is needed.'
              : 'Pack the items securely for pickup.'),
        link: '/my-profile/my-returns',
      });
      if (replacement) {
        void this.notifications.toVendor(rr.vendorId, {
          type: 'return.replacement',
          title: `Ship a replacement for ${rr.returnNumber}`,
          body: 'A ₹0 replacement order was added to your orders.',
          link: `/orders?id=${replacement}`,
        });
      }
    } else if (dto.action === 'reject') {
      if (rr.status !== ReturnStatus.REQUESTED && !(as === 'admin' && rr.status === ReturnStatus.APPROVED)) {
        throw new BadRequestException('This return cannot be rejected now');
      }
      if (!dto.note || dto.note.length < 5)
        throw new BadRequestException('Tell the customer why (at least 5 characters)');
      await this.returns.update(rr.id, {
        ...terms,
        status: ReturnStatus.REJECTED,
        decidedAt: new Date(),
        decisionNote: dto.note,
      });
      void this.notifications.toUser(rr.userId, {
        type: 'return.rejected',
        title: `Return ${rr.returnNumber} was not accepted`,
        body: `${dto.note} If you disagree, you can ask our support team to review it.`,
        link: '/my-profile/my-returns',
      });
    } else {
      if (Object.keys(terms).length) await this.returns.update(rr.id, terms);
      const condition: ItemCondition = dto.condition ?? (dto.restock === false ? 'damaged' : 'good');
      await this.receive(await this.load(id), condition, dto.note, actor.id);
    }
    this.audit.record({
      action: `return.${dto.action}`,
      entityType: 'return_request',
      entityId: rr.id,
      metadata: { as, by: actor.id, ...terms },
    });
    return this.get(id);
  }

  /** Admin terms for a return: who is responsible, penalty and customer deduction (validated). */
  private terms(
    rr: ReturnRequest,
    dto: Pick<DecideReturnDto, 'responsibility' | 'vendorPenalty' | 'customerDeduction'>,
  ) {
    const out: Partial<Pick<ReturnRequest, 'responsibility' | 'vendorPenalty' | 'customerDeduction'>> = {};
    if (dto.responsibility) out.responsibility = dto.responsibility;
    if (dto.vendorPenalty !== undefined) out.vendorPenalty = dto.vendorPenalty;
    if (dto.customerDeduction !== undefined) {
      if (dto.customerDeduction > rr.grossAmount)
        throw new BadRequestException("The deduction can't exceed the refund");
      out.customerDeduction = dto.customerDeduction;
    }
    return out;
  }

  /** Admin: decide or change who is responsible (and charges) before the return is completed. */
  async setResponsibility(
    id: string,
    dto: Pick<DecideReturnDto, 'responsibility' | 'vendorPenalty' | 'customerDeduction' | 'note'>,
    actor: AuthUser,
  ) {
    const rr = await this.load(id);
    if ([ReturnStatus.RECEIVED, ReturnStatus.CANCELLED].includes(rr.status))
      throw new BadRequestException('This return is already closed');
    await this.returns.update(rr.id, { ...this.terms(rr, dto), ...(dto.note ? { decisionNote: dto.note } : {}) });
    this.audit.record({
      action: 'return.responsibility',
      entityType: 'return_request',
      entityId: rr.id,
      metadata: { by: actor.id, ...dto },
    });
    return this.get(id);
  }

  /** Reverse pickup tracking (seller or admin). */
  async setPickup(
    id: string,
    dto: { pickupStatus: string; pickupCarrier?: string; pickupAwb?: string },
    vendorId?: string,
  ) {
    const rr = await this.load(id);
    if (vendorId && rr.vendorId !== vendorId) throw new NotFoundException('Return not found');
    if (rr.status !== ReturnStatus.APPROVED) throw new BadRequestException('Pickup is tracked for approved returns');
    await this.returns.update(rr.id, {
      pickupStatus: dto.pickupStatus,
      pickupCarrier: dto.pickupCarrier ?? rr.pickupCarrier,
      pickupAwb: dto.pickupAwb ?? rr.pickupAwb,
    });
    if (dto.pickupStatus === 'scheduled') {
      void this.notifications.toUser(rr.userId, {
        type: 'return.pickup',
        title: `Pickup scheduled for ${rr.returnNumber}`,
        body: [dto.pickupCarrier, dto.pickupAwb].filter(Boolean).join(' · '),
        link: '/my-profile/my-returns',
      });
    }
    return this.get(id);
  }

  /** A ₹0 package for the same items, which the seller fulfils like any order. Stock is reserved now. */
  private async createReplacement(rr: ReturnRequest): Promise<string> {
    return this.dataSource.transaction(async (manager) => {
      const original = await manager.findOneOrFail(VendorOrder, { where: { id: rr.vendorOrderId } });
      const existing = await manager.findOneBy(VendorOrder, { replacementForReturnId: rr.id });
      if (existing) return existing.id;
      await this.products.reserveStock(
        manager,
        rr.items.map((l) => ({ variantId: l.variantId, productId: l.productId, quantity: l.quantity })),

        { reason: 'replacement', ref: rr.returnNumber },
      );
      const sourceItems = new Map(
        (await manager.findBy(OrderItem, { vendorOrderId: original.id })).map((i) => [i.id, i]),
      );
      const vo = await manager.save(
        manager.create(VendorOrder, {
          vendorOrderNumber: `${original.vendorOrderNumber}-R${rr.returnNumber.split('-').pop()}`.slice(0, 40),
          orderId: original.orderId,
          vendorId: original.vendorId,
          status: VendorOrderStatus.PENDING,
          subtotal: 0,
          platformDiscount: 0,
          vendorDiscount: 0,
          taxTotal: 0,
          shippingTotal: 0,
          total: 0,
          commissionRate: 0,
          commissionAmount: 0,
          vendorEarning: 0,
          replacementForReturnId: rr.id,
          items: rr.items.map((l) => {
            const src = sourceItems.get(l.orderItemId);
            return manager.create(OrderItem, {
              productId: l.productId,
              variantId: l.variantId,
              variantSku: src?.variantSku ?? '',
              productName: l.productName,
              variantTitle: l.variantTitle,
              imageUrl: l.imageUrl,
              hsnCode: src?.hsnCode ?? null,
              unitPrice: 0,
              quantity: l.quantity,
              taxRate: 0,
              taxAmount: 0,
              discountAmount: 0,
              lineTotal: 0,
              vendorUnitPrice: 0,
              commissionAmount: 0,
              commission: null,
              // A replacement of a made-to-order item is made to the same request.
              customization: src?.customization ?? null,
            });
          }),
        }),
      );
      await manager.query(
        `INSERT INTO order_status_history ("vendorOrderId", "fromStatus", "toStatus", note, "changedById", "changedByRole") VALUES ($1, NULL, 'pending', $2, NULL, 'system')`,
        [vo.id, `Replacement for return ${rr.returnNumber}`],
      );
      // The parent order is open again until the replacement is delivered.
      await manager.query(`UPDATE orders SET status = 'in_progress' WHERE id = $1 AND status = 'completed'`, [
        original.orderId,
      ]);
      return vo.id;
    });
  }

  /**
   * Items are back and inspected. Money follows who is responsible (common/returns-policy.ts):
   * seller fault → their earning (and Route share) is reversed; courier/company → reversed for the
   * books but paid back as compensation (and a courier claim is opened); replacement → nothing reversed.
   * Only items in good condition go back on sale; the rest is recorded as a stock adjustment.
   */
  private async receive(rr: ReturnRequest, condition: ItemCondition, note: string | undefined, actorId: string) {
    if (rr.status !== ReturnStatus.APPROVED)
      throw new BadRequestException('Approve the return before marking it received');
    let plan: ReturnType<typeof settle>;
    try {
      plan = settle(rr.responsibility, rr.resolution);
    } catch (err) {
      throw new BadRequestException(
        (err as Error).message === 'Decide who is responsible before completing the return'
          ? 'Waiting for the marketplace to decide who is responsible for this return'
          : (err as Error).message,
      );
    }
    const deduction = plan.allowCustomerDeduction ? Math.min(rr.customerDeduction, rr.grossAmount) : 0;
    let routeShare = 0;
    await this.dataSource.transaction(async (manager) => {
      const vo = await manager.findOneOrFail(VendorOrder, {
        where: { id: rr.vendorOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (plan.reverseSeller) {
        const items = await manager.findBy(OrderItem, { vendorOrderId: vo.id });
        // Each item's own earning (price minus its commission): items can carry different commission rules.
        const earning = (i: OrderItem, qty: number) =>
          i.unitPrice * qty - Math.round((i.commissionAmount * qty) / i.quantity);
        const packageEarning = items.reduce((sum, i) => sum + earning(i, i.quantity), 0);
        const byId = new Map(items.map((i) => [i.id, i]));
        const returnedEarning = rr.items.reduce((sum, l) => {
          const i = byId.get(l.orderItemId);
          return sum + (i ? earning(i, l.quantity) : 0);
        }, 0);
        routeShare = packageEarning ? returnedEarning / packageEarning : 0;
        await this.ledger.reverseItems(manager, vo, rr.id, rr.returnNumber, routeShare);
        if (plan.compensateSeller) {
          // Not the seller's fault: they keep their earning (taxes for the returned goods stay reversed).
          const [taken] = (await manager.query(
            `SELECT COALESCE(-SUM(amount), 0)::bigint AS a FROM vendor_ledger_entries WHERE type = 'return' AND "returnRequestId" = $1`,
            [rr.id],
          )) as { a: string }[];
          if (Number(taken?.a ?? 0) > 0) {
            await this.ledger.post(manager, {
              vendorId: vo.vendorId,
              type: LedgerEntryType.COMPENSATION,
              amount: Number(taken!.a),
              vendorOrderId: vo.id,
              returnRequestId: rr.id,
              note: `Return ${rr.returnNumber}: ${rr.responsibility === 'courier' ? 'courier damage' : 'marketplace'} responsibility`,
            });
          }
        }
      }
      if (rr.vendorPenalty > 0) {
        await this.ledger.post(manager, {
          vendorId: vo.vendorId,
          type: LedgerEntryType.PENALTY,
          amount: -rr.vendorPenalty,
          vendorOrderId: vo.id,
          returnRequestId: rr.id,
          note: `Return ${rr.returnNumber}: agreed charge`,
        });
      }
      // Inspection: only good items return to sale; everything is logged.
      if (restocks(condition)) {
        await this.products.releaseStock(
          manager,
          rr.items.map((l) => ({ variantId: l.variantId, productId: l.productId, quantity: l.quantity })),

          { reason: 'return', ref: rr.returnNumber, actorId },
        );
      }
      for (const l of rr.items) {
        await manager.query(
          `INSERT INTO inventory_adjustments ("variantId", "productId", "vendorId", quantity, condition, "returnRequestId", note, "createdById") VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [l.variantId, l.productId, vo.vendorId, l.quantity, condition, rr.id, note ?? null, actorId],
        );
      }
      if (plan.courierClaim) {
        await manager.query(
          `INSERT INTO courier_claims ("returnRequestId", "vendorOrderId", carrier, awb, "amountClaimed") VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("returnRequestId") DO NOTHING`,
          [rr.id, vo.id, vo.carrier, vo.trackingNumber, rr.grossAmount],
        );
      }
      await manager.update(ReturnRequest, rr.id, {
        status: ReturnStatus.RECEIVED,
        receivedAt: new Date(),
        restocked: restocks(condition),
        inspectionCondition: condition,
        inspectionNote: note ?? null,
        pickupStatus: rr.pickupRequired ? 'delivered' : 'not_required',
        refundAmount: plan.refundCustomer ? rr.grossAmount - deduction : 0,
        customerDeduction: deduction,
      });
    });

    if (!plan.refundCustomer) {
      void this.notifications.toUser(rr.userId, {
        type: 'return.received',
        title: `Return ${rr.returnNumber} received`,
        body: 'Your replacement is on its way.',
        link: '/my-profile/my-returns',
      });
      if (plan.courierClaim)
        void this.notifications.toStaff({
          type: 'return.courier_claim',
          title: `Courier claim opened: ${rr.returnNumber}`,
          body: 'Collect packaging photos and tracking details for the claim.',
          link: '/returns?tab=claims',
        });
      return;
    }
    // Seller at fault: take their Route share back before refunding the customer.
    if (!plan.compensateSeller)
      await this.route.reverse(rr.vendorOrderId, { share: routeShare, returnRequestId: rr.id, reason: 'return' });
    await this.invoices
      .issueCreditNote(rr.id)
      .catch((err: Error) => this.logger.warn(`Credit note not issued: ${err.message}`));
    const refund = rr.grossAmount - deduction > 0 ? await this.payments.refundReturn(rr.id) : RefundStatus.PROCESSED;
    await this.loyalty.reverseForReturn(rr.vendorOrderId, rr.grossAmount, rr.id);
    void this.notifications.toUser(rr.userId, {
      type: 'return.refunded',
      title: `Return ${rr.returnNumber} received`,
      body:
        (deduction ? `₹${(deduction / 100).toFixed(2)} return charge applied. ` : '') +
        (refund === RefundStatus.NONE
          ? 'Our team will transfer your refund to your bank or UPI and share the reference.'
          : refund === RefundStatus.FAILED
            ? "We couldn't start the refund automatically; our team is on it."
            : 'Your refund is on its way to your original payment method (usually 5–7 working days).'),
      link: '/my-profile/my-returns',
    });
    if (refund === RefundStatus.NONE || refund === RefundStatus.FAILED) {
      void this.notifications.toStaff({
        type: 'return.refund_due',
        title: `Refund needed: ${rr.returnNumber}`,
        body:
          refund === RefundStatus.NONE
            ? 'Cash on delivery: refund by bank/UPI and record the reference.'
            : 'Automatic refund failed: retry or refund manually.',
        link: `/returns?id=${rr.id}`,
      });
    }
    if (plan.courierClaim)
      void this.notifications.toStaff({
        type: 'return.courier_claim',
        title: `Courier claim opened: ${rr.returnNumber}`,
        body: 'Collect packaging photos and tracking details for the claim.',
        link: '/returns?tab=claims',
      });
  }

  // ---------------- claims, stock adjustments, reports ----------------

  claims(status?: string) {
    return this.dataSource
      .query(
        `SELECT c.*, c."amountClaimed"::bigint AS "amountClaimed", c."amountRecovered"::bigint AS "amountRecovered", r."returnNumber", v."storeName"
         FROM courier_claims c JOIN return_requests r ON r.id = c."returnRequestId" JOIN vendors v ON v.id = r."vendorId"
        ${status ? 'WHERE c.status = $1' : ''} ORDER BY c."createdAt" DESC LIMIT 200`,
        status ? [status] : [],
      )
      .then((rows: Record<string, unknown>[]) =>
        rows.map((r) => ({ ...r, amountClaimed: Number(r.amountClaimed), amountRecovered: Number(r.amountRecovered) })),
      );
  }

  async updateClaim(
    id: string,
    dto: { status: string; amountRecovered?: number; note?: string; carrier?: string; awb?: string },
    actor: AuthUser,
  ) {
    const rows = (await this.dataSource.query(
      `UPDATE courier_claims SET status = $2, "amountRecovered" = COALESCE($3, "amountRecovered"), note = COALESCE($4, note), carrier = COALESCE($5, carrier), awb = COALESCE($6, awb), "updatedAt" = now() WHERE id = $1 RETURNING id`,
      [id, dto.status, dto.amountRecovered ?? null, dto.note ?? null, dto.carrier ?? null, dto.awb ?? null],
    )) as [unknown[], number];
    if (!rows[1]) throw new NotFoundException('Claim not found');
    this.audit.record({
      action: 'return.courier_claim',
      entityType: 'courier_claim',
      entityId: id,
      metadata: { by: actor.id, ...dto },
    });
    return { id };
  }

  adjustments(vendorId?: string, condition?: string) {
    const where = ['1=1'];
    const params: unknown[] = [];
    if (vendorId) {
      params.push(vendorId);
      where.push(`a."vendorId" = $${params.length}`);
    }
    if (condition) {
      params.push(condition);
      where.push(`a.condition = $${params.length}`);
    }
    return this.dataSource.query(
      `SELECT a.id, a.quantity, a.condition, a.note, a."createdAt", p.name AS "productName", pv.title AS variant, pv.sku, r."returnNumber", v."storeName"
         FROM inventory_adjustments a JOIN products p ON p.id = a."productId" JOIN product_variants pv ON pv.id = a."variantId"
         LEFT JOIN return_requests r ON r.id = a."returnRequestId" JOIN vendors v ON v.id = a."vendorId"
        WHERE ${where.join(' AND ')} ORDER BY a."createdAt" DESC LIMIT 300`,
      params,
    );
  }

  /** Who bore the cost of returns in a period, and what courier claims recovered. */
  async report(from: Date, to: Date) {
    const rows = (await this.dataSource.query(
      `SELECT responsibility, resolution, COUNT(*)::int AS returns, COALESCE(SUM("refundAmount"), 0)::bigint AS refunded,
              COALESCE(SUM("grossAmount"), 0)::bigint AS value, COALESCE(SUM("vendorPenalty"), 0)::bigint AS penalties, COALESCE(SUM("customerDeduction"), 0)::bigint AS deductions
         FROM return_requests WHERE status = 'received' AND "receivedAt" >= $1 AND "receivedAt" < $2 GROUP BY responsibility, resolution`,
      [from, to],
    )) as Record<string, string>[];
    const [claims] = (await this.dataSource.query(
      `SELECT COALESCE(SUM("amountClaimed"), 0)::bigint AS claimed, COALESCE(SUM("amountRecovered"), 0)::bigint AS recovered,
              COUNT(*) FILTER (WHERE status IN ('open', 'submitted'))::int AS open
         FROM courier_claims WHERE "createdAt" >= $1 AND "createdAt" < $2`,
      [from, to],
    )) as Record<string, string>[];
    const [stock] = (await this.dataSource.query(
      `SELECT COALESCE(SUM(quantity) FILTER (WHERE condition = 'good'), 0)::int AS restocked, COALESCE(SUM(quantity) FILTER (WHERE condition <> 'good'), 0)::int AS "notSellable"
         FROM inventory_adjustments WHERE "createdAt" >= $1 AND "createdAt" < $2`,
      [from, to],
    )) as Record<string, string>[];
    const byParty = rows.map((r) => ({
      responsibility: r.responsibility,
      resolution: r.resolution,
      returns: Number(r.returns),
      refunded: Number(r.refunded),
      value: Number(r.value),
      penalties: Number(r.penalties),
      deductions: Number(r.deductions),
    }));
    const marketplaceCost = byParty
      .filter((r) => r.responsibility === 'company' || r.responsibility === 'courier')
      .reduce((s, r) => s + r.refunded, 0);
    return {
      from,
      to,
      byParty,
      marketplaceCost,
      courier: {
        claimed: Number(claims?.claimed ?? 0),
        recovered: Number(claims?.recovered ?? 0),
        open: Number(claims?.open ?? 0),
      },
      stock: { restocked: Number(stock?.restocked ?? 0), notSellable: Number(stock?.notSellable ?? 0) },
    };
  }

  /** Admin: cash-on-delivery (or failed) refund paid by hand. */
  async markRefunded(id: string, reference: string, actor: AuthUser) {
    const rr = await this.load(id);
    if (rr.status !== ReturnStatus.RECEIVED) throw new BadRequestException('Only a received return can be refunded');
    if (rr.refundAmount <= 0) throw new BadRequestException('Nothing to refund for this return');
    if (rr.refundStatus === RefundStatus.PROCESSED || rr.refundStatus === RefundStatus.PENDING) {
      throw new BadRequestException('This return has already been refunded');
    }
    await this.returns.update(rr.id, { refundStatus: RefundStatus.PROCESSED, refundReference: reference });
    await this.payments.recordRefunded(rr.vendorOrderId, rr.refundAmount);
    this.audit.record({
      action: 'return.refunded_manually',
      entityType: 'return_request',
      entityId: rr.id,
      metadata: { by: actor.id },
    });
    void this.notifications.toUser(rr.userId, {
      type: 'return.refunded',
      title: `Refund sent for ${rr.returnNumber}`,
      body: `Reference: ${reference}`,
      link: '/my-profile/my-returns',
    });
    return this.get(id);
  }

  /** Admin: retry a failed automatic refund. */
  async retryRefund(id: string) {
    const rr = await this.load(id);
    if (rr.status !== ReturnStatus.RECEIVED || rr.refundStatus !== RefundStatus.FAILED) {
      throw new ForbiddenException('Only a failed refund can be retried');
    }
    await this.returns.update(rr.id, { refundStatus: RefundStatus.NONE });
    await this.payments.refundReturn(rr.id);
    return this.get(id);
  }

  /** Sellers who don't answer in time: the customer should not wait forever. */
  @Cron(CronExpression.EVERY_HOUR, { name: 'auto-approve-returns' })
  async autoApprove(): Promise<void> {
    if (!this.autoApproveHours) return;
    const cutoff = new Date(Date.now() - this.autoApproveHours * 60 * 60 * 1000);
    const stale = await this.returns.find({
      where: { status: ReturnStatus.REQUESTED, createdAt: LessThan(cutoff) },
      take: 200,
    });
    for (const rr of stale) {
      const { affected } = await this.returns.update(
        { id: rr.id, status: ReturnStatus.REQUESTED },
        {
          status: ReturnStatus.APPROVED,
          decidedAt: new Date(),
          decisionNote: 'Approved automatically: the seller did not respond in time.',
        },
      );
      if (!affected) continue;
      void this.notifications.toUser(rr.userId, {
        type: 'return.approved',
        title: `Return ${rr.returnNumber} approved`,
        body: 'Pack the items securely. The seller will arrange pickup or share the return address.',
        link: '/my-profile/my-returns',
      });
      void this.notifications.toVendor(rr.vendorId, {
        type: 'return.auto_approved',
        title: `Return ${rr.returnNumber} approved automatically`,
        body: `No response within ${this.autoApproveHours} hours.`,
        link: `/returns?id=${rr.id}`,
      });
    }
    if (stale.length) this.logger.log(`Auto-approved ${stale.length} returns`);
  }

  // ---------------- helpers ----------------

  async get(id: string) {
    return view(await this.load(id));
  }

  private async load(id: string): Promise<ReturnRequest> {
    const rr = await this.returns.findOne({ where: { id }, relations: { vendorOrder: { vendor: true, order: true } } });
    if (!rr) throw new NotFoundException('Return not found');
    return rr;
  }

  private async page(where: Record<string, unknown>, query: ReturnQueryDto) {
    // Search by return number or order number (sellers and staff type either).
    const term = query.search?.trim();
    const like = term ? ILike(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`) : null;
    const [items, total] = await this.returns.findAndCount({
      where: like
        ? [
            { ...where, returnNumber: like },
            { ...where, vendorOrder: { vendorOrderNumber: like } },
          ]
        : where,
      relations: { vendorOrder: { vendor: true, order: true } },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items.map(view), total, query);
  }

  private async policiesFor(productIds: string[]) {
    const products = productIds.length
      ? await this.dataSource
          .getRepository(Product)
          .find({ where: { id: In([...new Set(productIds)]) }, select: { id: true, categoryId: true } })
      : [];
    const byCategory = await this.categories.returnPolicies(
      products.map((p) => p.categoryId).filter((id): id is string => Boolean(id)),
      this.defaultWindowHours,
    );
    return new Map(
      products
        .map((p) => [p.id, p.categoryId ? byCategory.get(p.categoryId)! : undefined])
        .filter(([, v]) => Boolean(v)) as [
        string,
        { hours: number; reasons: string[] | null; allowReplacement: boolean },
      ][],
    );
  }

  /** Units of each order item already in a live (not rejected/cancelled) return. */
  private async returnedQuantities(vendorOrderIds: string[]): Promise<Map<string, number>> {
    if (!vendorOrderIds.length) return new Map();
    const live = await this.returns.find({
      where: { vendorOrderId: In(vendorOrderIds), status: In(LIVE) },
      select: { id: true, items: true },
    });
    const used = new Map<string, number>();
    for (const rr of live)
      for (const l of rr.items) used.set(l.orderItemId, (used.get(l.orderItemId) ?? 0) + l.quantity);
    return used;
  }
}

/** Public shape: hides the customer's account id from sellers and adds labels the UIs need. */
function view(rr: ReturnRequest) {
  const { vendorOrder, userId: _u, ...rest } = rr;
  return {
    ...rest,
    reasonLabel: RETURN_REASON_LABELS[rr.reason] ?? rr.reason,
    vendorOrderNumber: vendorOrder?.vendorOrderNumber,
    orderNumber: vendorOrder?.order?.orderNumber,
    paymentMethod: vendorOrder?.order?.paymentMethod,
    customer: vendorOrder?.order
      ? { name: vendorOrder.order.shippingAddress?.fullName, email: vendorOrder.order.contactEmail }
      : undefined,
    vendor: vendorOrder?.vendor ? { id: vendorOrder.vendor.id, storeName: vendorOrder.vendor.storeName } : undefined,
  };
}

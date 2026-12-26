import type { Customization } from '../../common/customization.js';
import type { CommissionSnapshot } from '../../common/commission.js';
import { CommissionService } from '../catalog/commission.service.js';
import { LoyaltyService } from '../loyalty/loyalty.module.js';
import { BadRequestException, ConflictException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { randomBytes } from 'node:crypto';
import { DataSource, In } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { OrderStatus, PaymentMethod, PaymentStatus, VendorOrderStatus, VendorStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { toAddressSnapshot } from '../addresses/address.entity.js';
import { AddressesService } from '../addresses/addresses.service.js';
import { AuditService } from '../audit/audit.service.js';
import { CartItem } from '../cart/entities/cart-item.entity.js';
import {
  FlashSaleSoldOutError,
  OutOfStockError,
  ProductsService,
  type StockLine,
} from '../catalog/products.service.js';
import type { Coupon } from '../coupons/coupon.entity.js';
import { CouponsService } from '../coupons/coupons.service.js';
import { PaymentsService } from '../payments/payments.service.js';
import { User } from '../users/entities/user.entity.js';
import { Vendor } from '../vendors/vendor.entity.js';
import type { CheckoutDto, CheckoutPreviewDto } from './dto/orders.dto.js';
import { OrderItem } from './entities/order-item.entity.js';
import { OrderStatusHistory } from './entities/order-status-history.entity.js';
import { Order } from './entities/order.entity.js';
import { VendorOrder } from './entities/vendor-order.entity.js';
import { ServiceabilityService } from '../shipping/serviceability.service.js';
import { SiteService } from '../operations/site.js';
import { REVIEW_AT, scoreRisk, shouldHold } from '../../common/risk.js';
import { OrderNotifier } from './order-notifier.service.js';
import { priceCart, type PricingResult } from './pricing.js';

interface CartLine {
  key: string;
  productId: string;
  variantId: string;
  sku: string;
  quantity: number;
  vendorId: string;
  unitPrice: number;
  taxRate: number;
  productName: string;
  variantTitle: string;
  imageUrl: string | null;
  weightGrams: number | null;
  hsnCode: string | null;
  categoryId: string;
  vendorUnitPrice: number;
  deliveryType: 'standard' | 'local';
  customization: Customization | null;
  commission?: CommissionSnapshot;
}

const ORDER_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newOrderNumber(): string {
  const date = new Date().toISOString().slice(2, 10).replace(/-/g, '');
  const random = [...randomBytes(6)].map((b) => ORDER_ALPHABET[b % ORDER_ALPHABET.length]).join('');
  return `MG${date}${random}`;
}

@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);
  private readonly commerce: AppConfig['commerce'];

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly products: ProductsService,
    private readonly coupons: CouponsService,
    private readonly addresses: AddressesService,
    private readonly payments: PaymentsService,
    private readonly notifier: OrderNotifier,
    private readonly serviceability: ServiceabilityService,
    private readonly site: SiteService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
    private readonly loyalty: LoyaltyService,
    private readonly commission: CommissionService,
  ) {
    this.commerce = config.get('commerce', { infer: true });
  }

  /** Totals for the current cart without side effects (cart page / coupon field). */
  async preview(userId: string, dto: CheckoutPreviewDto) {
    const lines = await this.loadCart(userId);
    const vendors = await this.loadVendors(lines);
    const coupon = dto.couponCode ? await this.coupons.findUsable(dto.couponCode, userId) : null;
    const { pricing, points } = await this.priceWithPoints(
      userId,
      lines,
      vendors,
      coupon,
      dto.redeemPoints ?? 0,
      false,
    );
    return this.summary(lines, pricing, coupon, points);
  }

  /**
   * Prices the cart, then applies loyalty points (capped by balance and LOYALTY_MAX_REDEEM_PERCENT
   * of the payable amount, shipping excluded). `strict` rejects more points than allowed instead of capping.
   */
  private async priceWithPoints(
    userId: string,
    lines: CartLine[],
    vendors: Map<string, Vendor>,
    coupon: Coupon | null,
    wanted: number,
    strict: boolean,
  ) {
    const base = this.price(lines, vendors, coupon, 0);
    const balance = await this.loyalty.balance(userId);
    const max = this.loyalty.maxRedeemable(balance, base.subtotal - base.discountTotal);
    if (strict && wanted > max) throw new BadRequestException(`You can use up to ${max} points on this order`);
    const used = Math.min(wanted, max);
    const pricing = used ? this.price(lines, vendors, coupon, this.loyalty.toMoney(used)) : base;
    return { pricing, points: { balance, maxRedeemable: max, used, pointValue: this.loyalty.settings.pointValue } };
  }

  /**
   * Places the order once per Idempotency-Key: a double click, a network retry or a second tab
   * returns the order already created instead of charging and reserving stock twice.
   */
  async checkout(actor: AuthUser, dto: CheckoutDto, req: Request) {
    const key = req.get('idempotency-key');
    if (!key || !/^[A-Za-z0-9_-]{8,64}$/.test(key)) return this.placeOrder(actor, dto, req);
    const claimed = (await this.dataSource.query(
      `INSERT INTO checkout_keys ("userId", key) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING key`,
      [actor.id, key],
    )) as unknown[];
    if (!claimed.length) {
      const [row] = (await this.dataSource.query(
        `SELECT "orderId" FROM checkout_keys WHERE "userId" = $1 AND key = $2`,
        [actor.id, key],
      )) as { orderId: string | null }[];
      if (!row?.orderId) throw new ConflictException('Your order is already being placed. Please wait a moment.');
      const order = await this.dataSource
        .getRepository(Order)
        .findOneOrFail({ where: { id: row.orderId }, relations: { vendorOrders: true } });
      return { order: this.publicOrder(order), payment: null, duplicate: true };
    }
    try {
      const result = await this.placeOrder(actor, dto, req);
      await this.dataSource.query(`UPDATE checkout_keys SET "orderId" = $3 WHERE "userId" = $1 AND key = $2`, [
        actor.id,
        key,
        (result.order as { id: string }).id,
      ]);
      return result;
    } catch (err) {
      // Nothing was placed: the customer may retry with the same key.
      await this.dataSource.query(`DELETE FROM checkout_keys WHERE "userId" = $1 AND key = $2`, [actor.id, key]);
      throw err;
    }
  }

  private async placeOrder(actor: AuthUser, dto: CheckoutDto, req: Request) {
    const user = await this.dataSource.getRepository(User).findOneByOrFail({ id: actor.id });
    if (!user.emailVerifiedAt)
      throw new BadRequestException('Please verify your email address before placing an order');
    if (dto.paymentMethod === PaymentMethod.RAZORPAY && !this.payments.onlineEnabled) {
      throw new BadRequestException('Online payment is currently unavailable');
    }

    const maintenance = await this.site.inMaintenance();
    if (maintenance.enabled) {
      throw new BadRequestException(
        maintenance.message || 'The shop is closed for maintenance. Please try again a little later.',
      );
    }
    const address = await this.addresses.get(user.id, dto.addressId);
    const lines = await this.loadCart(user.id);
    const vendors = await this.loadVendors(lines);
    const coupon = dto.couponCode ? await this.coupons.findUsable(dto.couponCode, user.id) : null;
    const { pricing, points } = await this.priceWithPoints(
      user.id,
      lines,
      vendors,
      coupon,
      dto.redeemPoints ?? 0,
      true,
    );
    if (pricing.couponError) throw new BadRequestException(pricing.couponError);

    // Every seller must be able to deliver to this pincode (and offer COD if chosen). Cached, fails open.
    // A package with a local-only item (fresh food, ice) goes with the seller's own delivery instead.
    const localVendors = this.localPackages(lines, vendors, address.postalCode);
    for (const vendor of vendors.values()) {
      if (localVendors.has(vendor.id)) continue;
      const grams = lines
        .filter((l) => l.vendorId === vendor.id)
        .reduce((sum, l) => sum + (l.weightGrams ?? 0) * l.quantity, 0);
      await this.serviceability.assertDeliverable(
        vendor.storeName,
        vendor.address.postalCode,
        address.postalCode,
        grams || 500,
        dto.paymentMethod === PaymentMethod.COD,
      );
    }

    const risk = await this.assessRisk(user, dto.paymentMethod, pricing.grandTotal, address.phone, req.ip ?? null);

    const stockLines: StockLine[] = lines.map((l) => ({
      variantId: l.variantId,
      productId: l.productId,
      quantity: l.quantity,
    }));
    const payOnline = dto.paymentMethod === PaymentMethod.RAZORPAY && pricing.grandTotal > 0;
    const orderNumber = newOrderNumber();
    const byKey = new Map(lines.map((l) => [l.key, l]));

    // One transaction: stock reservation, order, coupon use and cart clearing all commit together or not at all.
    let order: Order;
    try {
      order = await this.dataSource.transaction(async (manager) => {
        await this.products.reserveStock(manager, stockLines);
        const initialVendorStatus = payOnline ? VendorOrderStatus.AWAITING_PAYMENT : VendorOrderStatus.PENDING;
        const created = manager.create(Order, {
          orderNumber,
          userId: user.id,
          status: payOnline ? OrderStatus.PENDING_PAYMENT : OrderStatus.PLACED,
          paymentMethod: dto.paymentMethod,
          paymentStatus: pricing.grandTotal === 0 ? PaymentStatus.PAID : PaymentStatus.PENDING,
          currency: this.commerce.currency,
          subtotal: pricing.subtotal,
          discountTotal: pricing.discountTotal,
          taxTotal: pricing.taxTotal,
          shippingTotal: pricing.shippingTotal,
          grandTotal: pricing.grandTotal,
          pricesIncludeTax: this.commerce.pricesIncludeTax,
          couponId: coupon?.id ?? null,
          couponCode: coupon?.code ?? null,
          shippingAddress: toAddressSnapshot(address),
          contactEmail: user.email,
          notes: dto.notes ?? null,
          riskScore: risk.score,
          riskReasons: risk.reasons,
          clientIp: req.ip ?? null,
          paymentDueAt: payOnline ? new Date(Date.now() + this.commerce.paymentTimeoutMinutes * 60_000) : null,
          placedAt: payOnline ? null : new Date(),
          vendorOrders: pricing.groups.map((group, index) =>
            manager.create(VendorOrder, {
              vendorOrderNumber: `${orderNumber}-${index + 1}`,
              vendorId: group.vendorId,
              deliveryMode: localVendors.has(group.vendorId) ? 'local' : 'courier',
              status: initialVendorStatus,
              subtotal: group.subtotal,
              platformDiscount: group.platformDiscount,
              vendorDiscount: group.vendorDiscount,
              taxTotal: group.taxTotal,
              shippingTotal: group.shippingTotal,
              total: group.total,
              commissionRate: group.commissionRate,
              commissionAmount: group.commissionAmount,
              vendorEarning: group.vendorEarning,
              items: group.lines.map((priced) => {
                const line = byKey.get(priced.key)!;
                return manager.create(OrderItem, {
                  productId: line.productId,
                  variantId: line.variantId,
                  variantSku: line.sku,
                  productName: line.productName,
                  variantTitle: line.variantTitle,
                  imageUrl: line.imageUrl,
                  hsnCode: line.hsnCode,
                  unitPrice: priced.unitPrice,
                  quantity: priced.quantity,
                  taxRate: priced.taxRate,
                  taxAmount: priced.tax,
                  discountAmount: priced.discount + priced.pointsDiscount,
                  lineTotal: priced.total,
                  vendorUnitPrice: line.vendorUnitPrice,
                  commissionAmount: priced.commissionAmount,
                  commission: line.commission ?? null,
                  customization: line.customization,
                });
              }),
            }),
          ),
        });
        const saved = await manager.save(created);

        await manager.insert(
          OrderStatusHistory,
          saved.vendorOrders.map((vo) => ({
            vendorOrderId: vo.id,
            fromStatus: null,
            toStatus: initialVendorStatus,
            note: 'Order created',
            changedById: user.id,
            changedByRole: 'customer',
          })),
        );
        const couponDiscount = pricing.discountTotal - pricing.pointsDiscount;
        if (coupon && couponDiscount > 0) {
          await this.coupons.redeem(manager, coupon, user.id, saved.id, couponDiscount);
        }
        // Spends the points under a lock on the user; insufficient balance rolls the whole order back.
        await this.loyalty.redeem(manager, user.id, saved.id, points.used);
        await manager.delete(CartItem, { userId: user.id });
        return saved;
      });
    } catch (err) {
      if (err instanceof FlashSaleSoldOutError) {
        const failed = lines.find((l) => l.variantId === err.line.variantId);
        throw new BadRequestException(
          `The flash-sale quantity of "${failed?.productName ?? 'an item'}" just sold out. Its regular price is back in a moment: refresh your cart.`,
        );
      }
      if (err instanceof OutOfStockError) {
        const failed = lines.find((l) => l.variantId === err.line.variantId);
        throw new BadRequestException(`"${failed?.productName ?? 'An item'}" is out of stock or no longer available`);
      }
      throw err;
    }

    this.audit.record({
      action: 'order.created',
      entityType: 'order',
      entityId: order.id,
      metadata: { orderNumber, grandTotal: order.grandTotal, paymentMethod: dto.paymentMethod },
      req,
    });

    // 3) Online payment: open a gateway order. If that fails the order is cancelled and stock released.
    if (payOnline) {
      try {
        const payment = await this.payments.startPayment(order);
        return { order: this.publicOrder(order), payment };
      } catch (err) {
        this.logger.error(`Could not create gateway order for ${orderNumber}: ${(err as Error).message}`);
        await this.payments.abandonOrder(order.id, 'payment_gateway_error');
        throw new BadRequestException('We could not start the payment. Please try again.');
      }
    }

    this.notifier.orderPlaced(order.id);
    return { order: this.publicOrder(order), payment: null };
  }

  // ---------------------------------------------------------------------------

  private async loadCart(userId: string): Promise<CartLine[]> {
    const items = await this.dataSource
      .getRepository(CartItem)
      .find({ where: { userId }, order: { createdAt: 'ASC' } });
    if (!items.length) throw new BadRequestException('Your cart is empty');

    const sellable = await this.products.findSellableVariants(items.map((i) => i.variantId));

    const lines: CartLine[] = items.map((item) => {
      const entry = sellable.get(item.variantId);
      if (!entry) {
        throw new BadRequestException('Some items in your cart are no longer available. Please review your cart.');
      }
      const { product, variant } = entry;
      if (variant.stock < item.quantity) {
        throw new BadRequestException(`Only ${variant.stock} of "${product.name}" left in stock`);
      }
      if (product.isCustomizable && product.customizationRequired && !item.customization?.details) {
        throw new BadRequestException(`Add your customization details for "${product.name}" in your cart`);
      }
      return {
        key: item.id,
        productId: product.id,
        variantId: variant.id,
        sku: variant.sku,
        quantity: item.quantity,
        vendorId: product.vendorId,
        unitPrice: variant.price,
        vendorUnitPrice: variant.vendorPrice,
        categoryId: product.categoryId!, // only active products are sellable, and those always have a category
        taxRate: product.taxRate,
        productName: product.name,
        variantTitle: variant.title,
        imageUrl: variant.imageUrl ?? product.images[0]?.url ?? null,
        weightGrams: variant.weightGrams,
        hsnCode: product.hsnCode ?? null,
        deliveryType: product.deliveryType ?? 'standard',
        customization: product.isCustomizable ? (item.customization ?? null) : null,
      };
    });
    // The commission rule for each product, snapshotted onto the order lines.
    const rules = await this.commission.rulesForProducts(
      lines.map((l) => ({ id: l.productId, vendorId: l.vendorId, categoryId: l.categoryId })),
    );
    for (const l of lines) l.commission = rules.get(l.productId);
    return lines;
  }

  /** Fraud signals for this order (common/risk.ts). Read-only queries; never blocks on its own. */
  private async assessRisk(user: User, method: PaymentMethod, total: number, phone: string, ip: string | null) {
    const [row] = (await this.dataSource.query(
      `SELECT
         (SELECT COUNT(*)::int FROM orders WHERE "userId" = $1 AND "createdAt" > now() - interval '24 hours') AS "ordersLast24h",
         (SELECT COUNT(DISTINCT "userId")::int FROM orders WHERE "shippingAddress"->>'phone' = $2 AND "userId" <> $1 AND "createdAt" > now() - interval '30 days') AS "otherAccountsSamePhone",
         (SELECT COUNT(*)::int FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId"
           WHERE o."userId" = $1 AND o."paymentMethod" = 'cod' AND vo.status = 'returned' AND vo."updatedAt" > now() - interval '90 days') AS "codRefusals",
         (SELECT COUNT(*)::int FROM payments p JOIN orders o ON o.id = p."orderId"
           WHERE o."userId" = $1 AND p.status = 'failed' AND p."createdAt" > now() - interval '24 hours') AS "failedPayments24h",
         (SELECT COUNT(*)::int FROM orders WHERE $3::text IS NOT NULL AND "clientIp" = $3 AND "createdAt" > now() - interval '1 hour') AS "ordersFromIpLastHour"`,
      [user.id, phone, ip],
    )) as Record<string, number>[];
    const result = scoreRisk({
      paymentMethod: method === PaymentMethod.COD ? 'cod' : 'razorpay',
      total,
      accountAgeHours: (Date.now() - user.createdAt.getTime()) / 3_600_000,
      emailVerified: Boolean(user.emailVerifiedAt),
      ordersLast24h: Number(row?.ordersLast24h ?? 0),
      otherAccountsSamePhone: Number(row?.otherAccountsSamePhone ?? 0),
      codRefusals: Number(row?.codRefusals ?? 0),
      failedPayments24h: Number(row?.failedPayments24h ?? 0),
      ordersFromIpLastHour: Number(row?.ordersFromIpLastHour ?? 0),
    });
    return { ...result, held: shouldHold(result.score, method), review: result.score >= REVIEW_AT };
  }

  /**
   * Sellers whose package must go by local delivery (it holds a local-only item). Throws when the
   * address is outside that seller's local pincodes.
   */
  private localPackages(lines: CartLine[], vendors: Map<string, Vendor>, pincode: string): Set<string> {
    const local = new Set<string>();
    for (const line of lines.filter((l) => l.deliveryType === 'local')) {
      const vendor = vendors.get(line.vendorId)!;
      if (!vendor.localDeliveryEnabled || !vendor.localPincodes.includes(pincode.trim())) {
        throw new BadRequestException(
          `"${line.productName}" is delivered only near ${vendor.storeName}${vendor.localDeliveryEnabled && vendor.localPincodes.length ? ` (pincodes ${vendor.localPincodes.slice(0, 6).join(', ')}${vendor.localPincodes.length > 6 ? '…' : ''})` : ''}. Remove it or choose an address in that area.`,
        );
      }
      local.add(vendor.id);
    }
    return local;
  }

  private async loadVendors(lines: CartLine[]): Promise<Map<string, Vendor>> {
    const ids = [...new Set(lines.map((l) => l.vendorId))];
    const vendors = await this.dataSource.getRepository(Vendor).findBy({ id: In(ids), status: VendorStatus.APPROVED });
    if (vendors.length !== ids.length) {
      throw new BadRequestException('Some sellers in your cart are not accepting orders right now');
    }
    return new Map(vendors.map((v) => [v.id, v]));
  }

  private price(
    lines: CartLine[],
    vendors: Map<string, Vendor>,
    coupon: Coupon | null,
    pointsDiscount: number,
  ): PricingResult {
    return priceCart(
      lines.map((l) => ({
        key: l.key,
        vendorId: l.vendorId,
        unitPrice: l.unitPrice,
        vendorUnitPrice: l.vendorUnitPrice,
        commission: l.commission,
        quantity: l.quantity,
        taxRate: l.taxRate,
      })),
      {
        pricesIncludeTax: this.commerce.pricesIncludeTax,
        shippingFlatFee: this.commerce.shippingFlatFee,
        freeShippingThreshold: this.commerce.freeShippingThreshold,
        commissionRates: Object.fromEntries([...vendors.values()].map((v) => [v.id, v.commissionRate])),
        pointsDiscount,
        coupon: coupon
          ? {
              type: coupon.type,
              value: coupon.value,
              minOrderAmount: coupon.minOrderAmount,
              maxDiscountAmount: coupon.maxDiscountAmount,
              vendorId: coupon.vendorId,
            }
          : null,
      },
    );
  }

  /** Customer-facing totals: commission and vendor earnings are internal and never sent to shoppers. */
  private summary(
    lines: CartLine[],
    pricing: PricingResult,
    coupon: Coupon | null,
    points?: { balance: number; maxRedeemable: number; used: number; pointValue: number },
  ) {
    const byKey = new Map(lines.map((l) => [l.key, l]));
    return {
      currency: this.commerce.currency,
      pricesIncludeTax: this.commerce.pricesIncludeTax,
      coupon: coupon ? { code: coupon.code, error: pricing.couponError } : null,
      subtotal: pricing.subtotal,
      discountTotal: pricing.discountTotal,
      pointsDiscount: pricing.pointsDiscount,
      loyalty: points ?? null,
      taxTotal: pricing.taxTotal,
      shippingTotal: pricing.shippingTotal,
      grandTotal: pricing.grandTotal,
      shipments: pricing.groups.map((g) => ({
        vendorId: g.vendorId,
        subtotal: g.subtotal,
        discount: g.platformDiscount + g.vendorDiscount,
        taxTotal: g.taxTotal,
        shippingTotal: g.shippingTotal,
        total: g.total,
        items: g.lines.map((l) => ({
          productId: byKey.get(l.key)!.productId,
          variantId: byKey.get(l.key)!.variantId,
          sku: byKey.get(l.key)!.sku,
          name: byKey.get(l.key)!.productName,
          variantTitle: byKey.get(l.key)!.variantTitle,
          unitPrice: l.unitPrice,
          quantity: l.quantity,
          discount: l.discount,
          tax: l.tax,
          total: l.total,
        })),
      })),
    };
  }

  private publicOrder(order: Order) {
    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      currency: order.currency,
      grandTotal: order.grandTotal,
      paymentDueAt: order.paymentDueAt,
    };
  }
}

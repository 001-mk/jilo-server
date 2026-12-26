import { CouponType } from '../../common/enums.js';
import { lineCommission, type CommissionSnapshot } from '../../common/commission.js';
import { allocateProportionally, percentOf } from '../../common/utils/money.js';

/**
 * Pure checkout maths, all integers in minor units. Prices always come from the
 * catalog on the server; nothing the client sends is trusted for an amount.
 */
export interface PricingLine {
  key: string;
  vendorId: string;
  unitPrice: number;
  quantity: number;
  /** Percent. */
  taxRate: number;
  /** What the seller receives per unit (markup mode); equals unitPrice in commission mode. */
  vendorUnitPrice?: number;
  /** The commission rule for this line. Absent: percentage of `commissionRates[vendorId]` (legacy). */
  commission?: CommissionSnapshot;
}

export interface PricingCoupon {
  type: CouponType;
  value: number;
  minOrderAmount: number;
  maxDiscountAmount: number | null;
  /** null = platform-funded coupon for the whole cart. */
  vendorId: string | null;
}

export interface PricingOptions {
  pricesIncludeTax: boolean;
  shippingFlatFee: number;
  /** 0 disables free shipping. Applied per vendor (each ships separately). */
  freeShippingThreshold: number;
  commissionRates: Record<string, number>;
  coupon?: PricingCoupon | null;
  /** Loyalty points redeemed, already converted to minor units and capped. Platform-funded, spread over all lines. */
  pointsDiscount?: number;
}

export interface PricedLine extends PricingLine {
  gross: number;
  /** Coupon share. */
  discount: number;
  /** Loyalty points share (platform-funded). */
  pointsDiscount: number;
  /** Marketplace commission on this line (snapshot for the order item). */
  commissionAmount: number;
  tax: number;
  total: number;
}

export interface PricedGroup {
  vendorId: string;
  lines: PricedLine[];
  subtotal: number;
  platformDiscount: number;
  vendorDiscount: number;
  taxTotal: number;
  shippingTotal: number;
  total: number;
  commissionRate: number;
  commissionAmount: number;
  vendorEarning: number;
}

export interface PricingResult {
  groups: PricedGroup[];
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  shippingTotal: number;
  grandTotal: number;
  /** Part of discountTotal paid with loyalty points. */
  pointsDiscount: number;
  couponError: string | null;
}

const sum = (values: number[]) => values.reduce((total, v) => total + v, 0);

export function computeCouponDiscount(coupon: PricingCoupon, eligibleSubtotal: number): number {
  const raw =
    coupon.type === CouponType.PERCENTAGE ? percentOf(eligibleSubtotal, Math.min(coupon.value, 100)) : coupon.value;
  const capped = coupon.maxDiscountAmount !== null ? Math.min(raw, coupon.maxDiscountAmount) : raw;
  return Math.max(0, Math.min(capped, eligibleSubtotal));
}

export function priceCart(input: PricingLine[], options: PricingOptions): PricingResult {
  const lines: PricedLine[] = input.map((line) => ({
    ...line,
    gross: line.unitPrice * line.quantity,
    discount: 0,
    pointsDiscount: 0,
    commissionAmount: 0,
    tax: 0,
    total: 0,
  }));

  // ---- coupon ----
  let couponError: string | null = null;
  const coupon = options.coupon ?? null;
  if (coupon) {
    const eligible = lines.filter((l) => !coupon.vendorId || l.vendorId === coupon.vendorId);
    const eligibleSubtotal = sum(eligible.map((l) => l.gross));
    if (!eligible.length) {
      couponError = 'This coupon does not apply to the items in your cart';
    } else if (eligibleSubtotal < coupon.minOrderAmount) {
      couponError = `This coupon needs a minimum order of ₹${(coupon.minOrderAmount / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}${coupon.vendorId ? ' from this store' : ''}`;
    } else {
      const discount = computeCouponDiscount(coupon, eligibleSubtotal);
      const shares = allocateProportionally(
        discount,
        eligible.map((l) => l.gross),
      );
      eligible.forEach((line, i) => (line.discount = shares[i]!));
    }
  }

  // ---- loyalty points (after the coupon, over every line) ----
  if (options.pointsDiscount && options.pointsDiscount > 0) {
    const bases = lines.map((l) => l.gross - l.discount);
    const amount = Math.min(options.pointsDiscount, sum(bases));
    allocateProportionally(amount, bases).forEach((share, i) => (lines[i]!.pointsDiscount = share));
  }

  // ---- tax ----
  for (const line of lines) {
    const net = line.gross - line.discount - line.pointsDiscount;
    if (options.pricesIncludeTax) {
      line.tax = Math.round((net * line.taxRate) / (100 + line.taxRate));
      line.total = net;
    } else {
      line.tax = Math.round((net * line.taxRate) / 100);
      line.total = net + line.tax;
    }
  }

  // ---- per vendor ----
  const byVendor = new Map<string, PricedLine[]>();
  for (const line of lines) {
    byVendor.set(line.vendorId, [...(byVendor.get(line.vendorId) ?? []), line]);
  }

  const groups: PricedGroup[] = [...byVendor.entries()].map(([vendorId, vendorLines]) => {
    const subtotal = sum(vendorLines.map((l) => l.gross));
    const couponDiscount = sum(vendorLines.map((l) => l.discount));
    const points = sum(vendorLines.map((l) => l.pointsDiscount));
    const discount = couponDiscount + points;
    const vendorFunded = coupon?.vendorId === vendorId;
    // Points are always marketplace-funded, like a platform coupon: they never reduce the seller's earning.
    const platformDiscount = (vendorFunded ? 0 : couponDiscount) + points;
    const vendorDiscount = vendorFunded ? couponDiscount : 0;
    const taxTotal = sum(vendorLines.map((l) => l.tax));
    const itemsTotal = sum(vendorLines.map((l) => l.total));
    const freeShipping = options.freeShippingThreshold > 0 && subtotal - discount >= options.freeShippingThreshold;
    const shippingTotal = freeShipping ? 0 : options.shippingFlatFee;

    // Commission per line, by that line's rule. Seller-funded discounts reduce the commission base;
    // marketplace-funded ones (platform coupons, points) don't.
    for (const l of vendorLines) {
      const rule: CommissionSnapshot = l.commission ?? {
        ruleId: null,
        scope: 'global',
        mode: 'commission',
        type: 'percentage',
        rate: options.commissionRates[vendorId] ?? 0,
        fixedAmount: 0,
      };
      l.commissionAmount = lineCommission(rule, {
        unitPrice: l.unitPrice,
        vendorUnitPrice: l.vendorUnitPrice ?? l.unitPrice,
        quantity: l.quantity,
        vendorDiscount: vendorFunded ? l.discount : 0,
      });
    }
    const commissionAmount = sum(vendorLines.map((l) => l.commissionAmount));
    // Effective rate, for display: per-line rules can differ.
    const commissionRate = subtotal ? Math.round((commissionAmount / subtotal) * 10_000) / 100 : 0;
    const vendorEarning =
      subtotal - vendorDiscount - commissionAmount + shippingTotal + (options.pricesIncludeTax ? 0 : taxTotal);

    return {
      vendorId,
      lines: vendorLines,
      subtotal,
      platformDiscount,
      vendorDiscount,
      taxTotal,
      shippingTotal,
      total: itemsTotal + shippingTotal,
      commissionRate,
      commissionAmount,
      vendorEarning,
    };
  });

  return {
    groups,
    subtotal: sum(groups.map((g) => g.subtotal)),
    discountTotal: sum(groups.map((g) => g.platformDiscount + g.vendorDiscount)),
    taxTotal: sum(groups.map((g) => g.taxTotal)),
    shippingTotal: sum(groups.map((g) => g.shippingTotal)),
    grandTotal: sum(groups.map((g) => g.total)),
    pointsDiscount: sum(lines.map((l) => l.pointsDiscount)),
    couponError,
  };
}

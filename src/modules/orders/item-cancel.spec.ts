import { describe, expect, it } from 'vitest';
import { priceCart } from './pricing.js';
import { planItemCancellation, type CancelLine, type CancelPackage } from './item-cancel.js';

/** Builds a package exactly the way checkout prices it, so the plan is checked against real numbers. */
function priced(opts: { coupon?: 'platform' | 'vendor'; inclusive?: boolean; points?: number } = {}) {
  const r = priceCart(
    [
      { productId: 'p1', variantId: 'v1', vendorId: 'S', unitPrice: 49_900, quantity: 3, taxRate: 18 },
      { productId: 'p2', variantId: 'v2', vendorId: 'S', unitPrice: 12_345, quantity: 2, taxRate: 5 },
    ] as never,
    {
      pricesIncludeTax: opts.inclusive ?? true,
      shippingFlatFee: 4_000,
      freeShippingThreshold: 0,
      commissionRates: { S: 12.5 },
      pointsDiscount: opts.points,
      coupon: opts.coupon
        ? ({ type: 'percentage', value: 10, minOrderAmount: 0, maxDiscountAmount: null, vendorId: opts.coupon === 'vendor' ? 'S' : null } as never)
        : null,
    } as never,
  );
  const g = r.groups[0]!;
  const lines: CancelLine[] = g.lines.map((l, i) => ({
    id: `i${i + 1}`,
    quantity: l.quantity,
    unitPrice: l.unitPrice,
    lineTotal: l.total,
    taxAmount: l.tax,
    discountAmount: l.discount + l.pointsDiscount,
    commissionAmount: l.commissionAmount,
  }));
  const pkg: CancelPackage = {
    subtotal: g.subtotal,
    platformDiscount: g.platformDiscount,
    vendorDiscount: g.vendorDiscount,
    taxTotal: g.taxTotal,
    shippingTotal: g.shippingTotal,
    commissionAmount: g.commissionAmount,
    vendorEarning: g.vendorEarning,
  };
  return { lines, pkg, total: g.total };
}

describe('planItemCancellation', () => {
  for (const variant of [{}, { coupon: 'platform' as const }, { coupon: 'vendor' as const }, { inclusive: false }, { points: 5_000 }]) {
    it(`keeps every amount whole and consistent (${JSON.stringify(variant)})`, () => {
      const { lines, pkg, total } = priced(variant);
      const plan = planItemCancellation(lines, pkg, [{ orderItemId: 'i1', quantity: 1 }]);
      // Cut + remaining = original, for every line field.
      const l1 = lines[0]!;
      const n1 = plan.lines[0]!;
      const c1 = plan.cuts[0]!;
      expect(n1.quantity + c1.quantity).toBe(l1.quantity);
      expect(n1.lineTotal + c1.amount).toBe(l1.lineTotal);
      expect(n1.taxAmount + c1.tax).toBe(l1.taxAmount);
      expect(n1.discountAmount + c1.discount).toBe(l1.discountAmount);
      expect(n1.commissionAmount + c1.commission).toBe(l1.commissionAmount);
      // Package keeps adding up: remaining lines + shipping = what the customer still pays.
      const remainingLines = n1.lineTotal + lines[1]!.lineTotal;
      expect(total - plan.amount).toBe(remainingLines + pkg.shippingTotal);
      expect(plan.pkg.subtotal).toBe(pkg.subtotal - l1.unitPrice);
      expect(plan.pkg.shippingTotal).toBe(pkg.shippingTotal);
      // Integers only (paise).
      for (const v of [plan.amount, plan.earningCut, plan.pkg.vendorEarning, plan.pkg.platformDiscount, plan.pkg.vendorDiscount]) expect(Number.isInteger(v)).toBe(true);
      expect(plan.earningShare).toBeGreaterThan(0);
      expect(plan.earningShare).toBeLessThan(1);
      expect(plan.everything).toBe(false);
    });
  }

  it('matches re-pricing the smaller cart for the seller earning (no coupon)', () => {
    const { lines, pkg } = priced();
    const plan = planItemCancellation(lines, pkg, [{ orderItemId: 'i2', quantity: 2 }]);
    const smaller = priceCart(
      [{ productId: 'p1', variantId: 'v1', vendorId: 'S', unitPrice: 49_900, quantity: 3, taxRate: 18 }] as never,
      { pricesIncludeTax: true, shippingFlatFee: 4_000, freeShippingThreshold: 0, commissionRates: { S: 12.5 }, coupon: null } as never,
    ).groups[0]!;
    expect(plan.pkg.vendorEarning).toBe(smaller.vendorEarning);
    expect(plan.pkg.commissionAmount).toBe(smaller.commissionAmount);
    expect(plan.pkg.subtotal).toBe(smaller.subtotal);
  });

  it('keeps seller-funded discounts on the seller side', () => {
    const { lines, pkg } = priced({ coupon: 'vendor' });
    const plan = planItemCancellation(lines, pkg, [{ orderItemId: 'i1', quantity: 2 }]);
    expect(plan.pkg.platformDiscount).toBe(0);
    expect(plan.pkg.vendorDiscount).toBeLessThan(pkg.vendorDiscount);
  });

  it('flags cancelling every unit so the caller uses a full cancellation', () => {
    const { lines, pkg } = priced();
    const plan = planItemCancellation(lines, pkg, [{ orderItemId: 'i1', quantity: 3 }, { orderItemId: 'i2', quantity: 2 }]);
    expect(plan.everything).toBe(true);
  });

  it('merges repeated lines and rejects bad requests', () => {
    const { lines, pkg } = priced();
    expect(planItemCancellation(lines, pkg, [{ orderItemId: 'i1', quantity: 1 }, { orderItemId: 'i1', quantity: 1 }]).cuts[0]!.quantity).toBe(2);
    expect(() => planItemCancellation(lines, pkg, [{ orderItemId: 'i1', quantity: 4 }])).toThrow(/Only 3/);
    expect(() => planItemCancellation(lines, pkg, [{ orderItemId: 'nope', quantity: 1 }])).toThrow(/not in this package/);
    expect(() => planItemCancellation(lines, pkg, [{ orderItemId: 'i1', quantity: 0 }])).toThrow(/at least 1/);
    expect(() => planItemCancellation(lines, pkg, [])).toThrow(/at least one/);
  });
});

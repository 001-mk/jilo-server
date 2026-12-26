import { CouponType } from '../../common/enums.js';
import { allocateProportionally } from '../../common/utils/money.js';
import { priceCart, type PricingOptions } from './pricing.js';

const base: PricingOptions = {
  pricesIncludeTax: true,
  shippingFlatFee: 0,
  freeShippingThreshold: 0,
  commissionRates: { A: 10, B: 20 },
};

describe('allocateProportionally', () => {
  it('splits exactly, never losing or inventing a paisa', () => {
    const parts = allocateProportionally(100, [1, 1, 1]);
    expect(parts.reduce((a, b) => a + b, 0)).toBe(100);
    expect(parts.sort((a, b) => a - b)).toEqual([33, 33, 34]);
  });

  it('returns zeros when there is nothing to split', () => {
    expect(allocateProportionally(0, [5, 5])).toEqual([0, 0]);
  });
});

describe('priceCart', () => {
  it('groups lines by vendor and computes commission and earnings', () => {
    const result = priceCart(
      [
        { key: '1', vendorId: 'A', unitPrice: 10_000, quantity: 2, taxRate: 0 },
        { key: '2', vendorId: 'B', unitPrice: 5_000, quantity: 1, taxRate: 0 },
      ],
      base,
    );
    expect(result.groups).toHaveLength(2);
    expect(result.grandTotal).toBe(25_000);
    const a = result.groups.find((g) => g.vendorId === 'A')!;
    expect(a.commissionAmount).toBe(2_000);
    expect(a.vendorEarning).toBe(18_000);
  });

  it('extracts included tax without changing the total', () => {
    const result = priceCart([{ key: '1', vendorId: 'A', unitPrice: 11_800, quantity: 1, taxRate: 18 }], base);
    expect(result.grandTotal).toBe(11_800);
    expect(result.taxTotal).toBe(1_800);
  });

  it('adds tax on top when prices exclude tax, and passes it to the vendor', () => {
    const result = priceCart([{ key: '1', vendorId: 'A', unitPrice: 10_000, quantity: 1, taxRate: 18 }], {
      ...base,
      pricesIncludeTax: false,
    });
    expect(result.grandTotal).toBe(11_800);
    expect(result.groups[0]!.vendorEarning).toBe(10_000 - 1_000 + 1_800);
  });

  it('platform coupon is spread across vendors and funded by the platform', () => {
    const result = priceCart(
      [
        { key: '1', vendorId: 'A', unitPrice: 10_000, quantity: 1, taxRate: 0 },
        { key: '2', vendorId: 'B', unitPrice: 10_000, quantity: 1, taxRate: 0 },
      ],
      {
        ...base,
        coupon: { type: CouponType.PERCENTAGE, value: 10, minOrderAmount: 0, maxDiscountAmount: null, vendorId: null },
      },
    );
    expect(result.discountTotal).toBe(2_000);
    expect(result.grandTotal).toBe(18_000);
    const a = result.groups.find((g) => g.vendorId === 'A')!;
    expect(a.platformDiscount).toBe(1_000);
    // vendor earning ignores platform-funded discount
    expect(a.vendorEarning).toBe(9_000);
  });

  it('vendor coupon only discounts that vendor and reduces their earning', () => {
    const result = priceCart(
      [
        { key: '1', vendorId: 'A', unitPrice: 10_000, quantity: 1, taxRate: 0 },
        { key: '2', vendorId: 'B', unitPrice: 10_000, quantity: 1, taxRate: 0 },
      ],
      {
        ...base,
        coupon: { type: CouponType.FIXED, value: 3_000, minOrderAmount: 0, maxDiscountAmount: null, vendorId: 'A' },
      },
    );
    const a = result.groups.find((g) => g.vendorId === 'A')!;
    const b = result.groups.find((g) => g.vendorId === 'B')!;
    expect(a.vendorDiscount).toBe(3_000);
    expect(b.platformDiscount + b.vendorDiscount).toBe(0);
    expect(a.vendorEarning).toBe(7_000 - 700);
  });

  it('caps discounts and rejects carts under the minimum', () => {
    const lines = [{ key: '1', vendorId: 'A', unitPrice: 1_000, quantity: 1, taxRate: 0 }];
    const capped = priceCart(lines, {
      ...base,
      coupon: { type: CouponType.FIXED, value: 5_000, minOrderAmount: 0, maxDiscountAmount: null, vendorId: null },
    });
    expect(capped.grandTotal).toBe(0);

    const tooSmall = priceCart(lines, {
      ...base,
      coupon: {
        type: CouponType.PERCENTAGE,
        value: 10,
        minOrderAmount: 2_000,
        maxDiscountAmount: null,
        vendorId: null,
      },
    });
    expect(tooSmall.couponError).toMatch(/minimum/);
    expect(tooSmall.discountTotal).toBe(0);
  });

  it('charges shipping per vendor unless the free-shipping threshold is met', () => {
    const result = priceCart(
      [
        { key: '1', vendorId: 'A', unitPrice: 50_000, quantity: 1, taxRate: 0 },
        { key: '2', vendorId: 'B', unitPrice: 1_000, quantity: 1, taxRate: 0 },
      ],
      { ...base, shippingFlatFee: 4_000, freeShippingThreshold: 49_900 },
    );
    expect(result.shippingTotal).toBe(4_000);
    expect(result.grandTotal).toBe(55_000);
  });
});

describe('priceCart with loyalty points', () => {
  const lines = [
    { key: '1', vendorId: 'A', unitPrice: 30_000, quantity: 1, taxRate: 0 },
    { key: '2', vendorId: 'B', unitPrice: 10_000, quantity: 1, taxRate: 0 },
  ];

  it('spreads points over all sellers as a platform-funded discount', () => {
    const result = priceCart(lines, { ...base, pointsDiscount: 4_000 });
    expect(result.pointsDiscount).toBe(4_000);
    expect(result.grandTotal).toBe(36_000);
    const a = result.groups.find((g) => g.vendorId === 'A')!;
    const b = result.groups.find((g) => g.vendorId === 'B')!;
    expect(a.platformDiscount).toBe(3_000);
    expect(b.platformDiscount).toBe(1_000);
    // Sellers earn as if no points were used.
    expect(a.vendorEarning).toBe(27_000);
    expect(b.vendorEarning).toBe(8_000);
  });

  it('stacks after a vendor coupon without turning points into a vendor-funded discount', () => {
    const result = priceCart(lines, {
      ...base,
      pointsDiscount: 1_000,
      coupon: { type: CouponType.FIXED, value: 2_000, minOrderAmount: 0, maxDiscountAmount: null, vendorId: 'A' },
    });
    const a = result.groups.find((g) => g.vendorId === 'A')!;
    expect(a.vendorDiscount).toBe(2_000);
    expect(result.discountTotal).toBe(3_000);
    expect(result.pointsDiscount).toBe(1_000);
  });

  it('never discounts below zero', () => {
    const result = priceCart(lines, { ...base, pointsDiscount: 999_999 });
    expect(result.pointsDiscount).toBe(40_000);
    expect(result.grandTotal).toBe(0);
  });
});

describe('priceCart with commission rules per line', () => {
  it('mixes markup and commission lines from the same seller', () => {
    const result = priceCart(
      [
        // markup: seller wants ₹500, customer pays ₹600 → marketplace ₹100
        {
          key: 'm',
          vendorId: 'A',
          unitPrice: 60_000,
          vendorUnitPrice: 50_000,
          quantity: 1,
          taxRate: 0,
          commission: { ruleId: 'r1', scope: 'vendor', mode: 'markup', type: 'percentage', rate: 20, fixedAmount: 0 },
        },
        // fixed commission: ₹5 per unit × 4
        {
          key: 'f',
          vendorId: 'A',
          unitPrice: 4_000,
          vendorUnitPrice: 4_000,
          quantity: 4,
          taxRate: 0,
          commission: { ruleId: 'r2', scope: 'category', mode: 'commission', type: 'fixed', rate: 0, fixedAmount: 500 },
        },
      ],
      base,
    );
    const a = result.groups[0]!;
    expect(a.lines.map((l) => l.commissionAmount)).toEqual([10_000, 2_000]);
    expect(a.commissionAmount).toBe(12_000);
    expect(a.vendorEarning).toBe(60_000 + 16_000 - 12_000); // seller gets ₹500 + (₹160 − ₹20)
  });

  it('a seller-funded coupon reduces the commission base, a platform coupon does not', () => {
    const line = {
      key: '1',
      vendorId: 'A',
      unitPrice: 10_000,
      vendorUnitPrice: 10_000,
      quantity: 1,
      taxRate: 0,
      commission: {
        ruleId: 'g',
        scope: 'global' as const,
        mode: 'commission' as const,
        type: 'percentage' as const,
        rate: 10,
        fixedAmount: 0,
      },
    };
    const coupon = { type: CouponType.FIXED, value: 2_000, minOrderAmount: 0, maxDiscountAmount: null };
    expect(priceCart([line], { ...base, coupon: { ...coupon, vendorId: 'A' } }).groups[0]!.commissionAmount).toBe(800);
    expect(priceCart([line], { ...base, coupon: { ...coupon, vendorId: null } }).groups[0]!.commissionAmount).toBe(
      1_000,
    );
  });
});

import { describe, expect, it } from 'vitest';
import { customerPrice, lineCommission, resolveRule, type CommissionRule } from './commission.js';

const rule = (r: Partial<CommissionRule>): CommissionRule => ({
  id: r.scope ?? 'g',
  scope: 'global',
  scopeId: null,
  mode: 'commission',
  type: 'percentage',
  rate: 10,
  fixedAmount: 0,
  isActive: true,
  ...r,
});
const rules: CommissionRule[] = [
  rule({ id: 'global', rate: 10 }),
  rule({ id: 'veg', scope: 'category', scopeId: 'cat-veg', type: 'fixed', rate: 0, fixedAmount: 500 }),
  rule({ id: 'food', scope: 'category', scopeId: 'cat-food', rate: 5 }),
  rule({ id: 'acme', scope: 'vendor', scopeId: 'v-acme', mode: 'markup', rate: 20 }),
  rule({
    id: 'special',
    scope: 'product',
    scopeId: 'p-special',
    mode: 'markup',
    type: 'hybrid',
    rate: 10,
    fixedAmount: 2000,
  }),
  rule({ id: 'off', scope: 'vendor', scopeId: 'v-off', rate: 50, isActive: false }),
];

describe('commission rules', () => {
  it('picks product > vendor > category (own, then parent) > global', () => {
    expect(resolveRule(rules, { productId: 'p-special', vendorId: 'v-acme', categoryIds: ['cat-veg'] }).ruleId).toBe(
      'special',
    );
    expect(resolveRule(rules, { productId: 'p-x', vendorId: 'v-acme', categoryIds: ['cat-veg'] }).ruleId).toBe('acme');
    expect(
      resolveRule(rules, { productId: 'p-x', vendorId: 'v-other', categoryIds: ['cat-veg', 'cat-food'] }).ruleId,
    ).toBe('veg');
    expect(
      resolveRule(rules, { productId: 'p-x', vendorId: 'v-other', categoryIds: ['cat-sub', 'cat-food'] }).ruleId,
    ).toBe('food');
    expect(resolveRule(rules, { vendorId: 'v-other', categoryIds: [] }).ruleId).toBe('global');
  });

  it('ignores inactive rules', () => {
    expect(resolveRule(rules, { vendorId: 'v-off', categoryIds: [] }).ruleId).toBe('global');
  });

  it('markup: seller price + margin = customer price (the guide examples)', () => {
    const markup20 = resolveRule(rules, { vendorId: 'v-acme', categoryIds: [] });
    expect(customerPrice(50_000, markup20, null)).toBe(60_000); // ₹500 + 20% = ₹600
    const special = resolveRule(rules, { productId: 'p-special', vendorId: 'v-x', categoryIds: [] });
    expect(customerPrice(100_000, special, null)).toBe(112_000); // hybrid: ₹1,000 + 10% (₹100) + ₹20 = ₹1,120
  });

  it('never prices above MRP; the margin shrinks instead', () => {
    const markup20 = resolveRule(rules, { vendorId: 'v-acme', categoryIds: [] });
    expect(customerPrice(50_000, markup20, 55_000)).toBe(55_000);
    expect(customerPrice(50_000, markup20, 40_000)).toBe(50_000); // MRP below seller price: seller price stands
  });

  it('commission mode leaves the price and takes a cut', () => {
    const global = resolveRule(rules, { vendorId: 'v-x', categoryIds: [] });
    expect(customerPrice(60_000, global, null)).toBe(60_000);
    expect(lineCommission(global, { unitPrice: 60_000, vendorUnitPrice: 60_000, quantity: 1, vendorDiscount: 0 })).toBe(
      6_000,
    ); // 10% of ₹600 = ₹60
  });

  it('fixed and hybrid commission are per unit', () => {
    const veg = resolveRule(rules, { vendorId: 'v-x', categoryIds: ['cat-veg'] });
    expect(lineCommission(veg, { unitPrice: 4_000, vendorUnitPrice: 4_000, quantity: 3, vendorDiscount: 0 })).toBe(
      1_500,
    ); // ₹5 × 3
  });

  it('markup commission is the difference and never exceeds what the line sold for', () => {
    const markup20 = resolveRule(rules, { vendorId: 'v-acme', categoryIds: [] });
    expect(
      lineCommission(markup20, { unitPrice: 60_000, vendorUnitPrice: 50_000, quantity: 2, vendorDiscount: 0 }),
    ).toBe(20_000);
    expect(
      lineCommission(markup20, { unitPrice: 60_000, vendorUnitPrice: 50_000, quantity: 1, vendorDiscount: 55_000 }),
    ).toBe(5_000);
  });
});

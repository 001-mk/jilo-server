import { describe, expect, it } from 'vitest';
import { restocks, returnDeadline, settle, suggestedResponsibility } from './returns-policy.js';

describe('returns policy', () => {
  it('suggests who is responsible from the reason', () => {
    expect(suggestedResponsibility('defective')).toBe('vendor');
    expect(suggestedResponsibility('expired')).toBe('vendor');
    expect(suggestedResponsibility('size_fit')).toBe('customer_policy');
    expect(suggestedResponsibility('damaged')).toBe('pending');
    expect(suggestedResponsibility('missing_item')).toBe('pending');
  });

  it('seller fault: refund and reverse the seller', () => {
    expect(settle('vendor', 'refund')).toEqual({
      refundCustomer: true,
      reverseSeller: true,
      compensateSeller: false,
      courierClaim: false,
      allowCustomerDeduction: false,
    });
  });

  it('courier damage: refund, seller kept whole, claim the courier', () => {
    expect(settle('courier', 'refund')).toMatchObject({
      refundCustomer: true,
      compensateSeller: true,
      courierClaim: true,
    });
  });

  it('marketplace error: refund, seller kept whole, no claim', () => {
    expect(settle('company', 'refund')).toMatchObject({
      refundCustomer: true,
      compensateSeller: true,
      courierClaim: false,
    });
  });

  it('change of mind within policy: sale undone, deduction allowed', () => {
    expect(settle('customer_policy', 'refund')).toMatchObject({
      reverseSeller: true,
      compensateSeller: false,
      allowCustomerDeduction: true,
    });
  });

  it('replacement keeps the original sale and payment', () => {
    expect(settle('vendor', 'replacement')).toMatchObject({
      refundCustomer: false,
      reverseSeller: false,
      compensateSeller: false,
    });
    expect(settle('courier', 'replacement').courierClaim).toBe(true);
  });

  it('refuses to complete undecided or customer-caused returns', () => {
    expect(() => settle('pending', 'refund')).toThrow(/Decide who is responsible/);
    expect(() => settle('customer', 'refund')).toThrow(/rejected/);
  });

  it('only good items go back on sale', () => {
    expect(restocks('good')).toBe(true);
    for (const c of ['damaged', 'expired', 'repairable', 'unsafe', 'missing'] as const) expect(restocks(c)).toBe(false);
  });

  it('return windows in hours ("same day", "24 hours")', () => {
    const d = new Date('2026-11-25T10:00:00Z');
    expect(returnDeadline(d, 24)?.toISOString()).toBe('2026-11-26T10:00:00.000Z');
    expect(returnDeadline(d, 0)).toBeNull();
    expect(returnDeadline(null, 24)).toBeNull();
  });
});

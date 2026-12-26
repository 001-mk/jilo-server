import { describe, expect, it } from 'vitest';
import { HOLD_AT, REVIEW_AT, scoreRisk, shouldHold, type RiskSignals } from './risk.js';

const base: RiskSignals = {
  paymentMethod: 'razorpay',
  total: 1_000_00,
  accountAgeHours: 24 * 30,
  emailVerified: true,
  ordersLast24h: 0,
  otherAccountsSamePhone: 0,
  codRefusals: 0,
  failedPayments24h: 0,
  ordersFromIpLastHour: 0,
};

describe('order risk', () => {
  it('a normal prepaid order scores 0', () => {
    expect(scoreRisk(base)).toEqual({ score: 0, reasons: [] });
  });

  it('a big COD order from a brand-new account is reviewed but not held', () => {
    const r = scoreRisk({ ...base, paymentMethod: 'cod', total: 15_000_00, accountAgeHours: 2 });
    expect(r.score).toBe(40);
    expect(r.score).toBeGreaterThanOrEqual(REVIEW_AT);
    expect(shouldHold(r.score, 'cod')).toBe(false);
  });

  it('a COD order from someone who refused COD before, sharing a phone, is held', () => {
    const r = scoreRisk({ ...base, paymentMethod: 'cod', total: 12_000_00, codRefusals: 1, otherAccountsSamePhone: 3 });
    expect(r.score).toBeGreaterThanOrEqual(HOLD_AT);
    expect(shouldHold(r.score, 'cod')).toBe(true);
    expect(r.reasons).toContain('Refused cash-on-delivery before');
  });

  it('prepaid orders are never held, only reviewed', () => {
    const r = scoreRisk({
      ...base,
      total: 60_000_00,
      accountAgeHours: 1,
      ordersLast24h: 5,
      failedPayments24h: 4,
      ordersFromIpLastHour: 9,
    });
    expect(r.score).toBeGreaterThanOrEqual(HOLD_AT);
    expect(shouldHold(r.score, 'razorpay')).toBe(false);
  });

  it('caps at 100', () => {
    const r = scoreRisk({
      paymentMethod: 'cod',
      total: 60_000_00,
      accountAgeHours: 1,
      emailVerified: false,
      ordersLast24h: 9,
      otherAccountsSamePhone: 5,
      codRefusals: 3,
      failedPayments24h: 5,
      ordersFromIpLastHour: 9,
    });
    expect(r.score).toBe(100);
  });
});

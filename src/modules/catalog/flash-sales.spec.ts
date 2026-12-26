import { describe, expect, it } from 'vitest';
import { checkSalePrice, salePhase } from './flash-sales.js';

describe('salePhase', () => {
  const s = { startsAt: new Date('2026-12-01T10:00:00Z'), endsAt: new Date('2026-12-01T12:00:00Z'), cancelledAt: null };
  it('follows the window', () => {
    expect(salePhase(s, new Date('2026-12-01T09:59:59Z'))).toBe('upcoming');
    expect(salePhase(s, new Date('2026-12-01T10:00:00Z'))).toBe('live');
    expect(salePhase(s, new Date('2026-12-01T11:59:59Z'))).toBe('live');
    expect(salePhase(s, new Date('2026-12-01T12:00:00Z'))).toBe('ended');
  });
  it('a cancelled sale is cancelled whatever the time', () => {
    expect(salePhase({ ...s, cancelledAt: new Date() }, new Date('2026-12-01T11:00:00Z'))).toBe('cancelled');
  });
});

describe('checkSalePrice', () => {
  it('accepts a real discount of at least the minimum', () => {
    expect(checkSalePrice(100_000, 90_000, 10)).toBeNull();
    expect(checkSalePrice(100_000, 50_000, 10)).toBeNull();
  });
  it('rejects a price that is not lower, too small a discount, or nonsense', () => {
    expect(checkSalePrice(100_000, 100_000, 10)).toMatch(/lower/);
    expect(checkSalePrice(100_000, 120_000, 0)).toMatch(/lower/);
    expect(checkSalePrice(100_000, 95_000, 10)).toMatch(/at least 10%/);
    expect(checkSalePrice(100_000, 0, 10)).toMatch(/Enter/);
    expect(checkSalePrice(100_000, 12.5, 10)).toMatch(/Enter/);
  });
  it('rounds the allowed maximum down to whole paise', () => {
    expect(checkSalePrice(999, 899, 10)).toBeNull(); // 999 × 0.9 = 899.1 → 899
    expect(checkSalePrice(999, 900, 10)).toMatch(/at least/);
  });
});

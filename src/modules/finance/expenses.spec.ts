import { describe, expect, it } from 'vitest';
import { profitAndLoss } from './expenses.js';

describe('profitAndLoss', () => {
  it('nets discounts, gateway fees, compensation, penalties and expenses from commission', () => {
    const r = profitAndLoss({
      commission: 1_000_00,
      platformDiscounts: 100_00,
      gatewayFees: 20_00,
      sellerCompensation: 30_00,
      penaltiesCollected: 5_00,
      operatingExpenses: 500_00,
    });
    expect(r.netRevenue).toBe(900_00);
    expect(r.contribution).toBe(900_00 - 20_00 - 30_00 + 5_00);
    expect(r.netProfit).toBe(855_00 - 500_00);
    expect(r.marginPercent).toBe(35.5);
  });

  it('reports a loss and no margin when there is no commission', () => {
    const r = profitAndLoss({ commission: 0, platformDiscounts: 0, gatewayFees: 0, sellerCompensation: 0, penaltiesCollected: 0, operatingExpenses: 1_000 });
    expect(r.netProfit).toBe(-1_000);
    expect(r.marginPercent).toBeNull();
  });
});

describe('profitAndLoss with advertising', () => {
  it('counts sponsored-product spend as revenue and in the margin base', () => {
    const r = profitAndLoss({ commission: 1_000_00, platformDiscounts: 0, gatewayFees: 0, sellerCompensation: 0, penaltiesCollected: 0, operatingExpenses: 0, advertisingRevenue: 250_00 });
    expect(r.netRevenue).toBe(1_250_00);
    expect(r.netProfit).toBe(1_250_00);
    expect(r.marginPercent).toBe(100);
  });
});

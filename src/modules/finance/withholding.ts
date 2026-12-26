import type { VendorOrder } from '../orders/entities/vendor-order.entity.js';

/**
 * Value of the seller's supply excluding GST, after seller-funded discounts and before shipping.
 * TCS (CGST s.52) and TDS (s.194-O, where GST is shown separately) are both computed on this.
 * Platform-funded discounts do not reduce it: the seller still receives the full price.
 */
export function taxableValue(
  vo: Pick<VendorOrder, 'subtotal' | 'vendorDiscount' | 'taxTotal'>,
  pricesIncludeTax: boolean,
): number {
  const sale = vo.subtotal - vo.vendorDiscount;
  return Math.max(0, pricesIncludeTax ? sale - vo.taxTotal : sale);
}

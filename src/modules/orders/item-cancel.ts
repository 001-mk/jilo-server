/**
 * Cancelling some units of a package before it ships. Pure money maths (unit-tested), kept apart from
 * the transaction in OrdersService.cancelItems.
 *
 * Model (matches how returns already work):
 *  - The cancelled units leave the order lines: quantity, line total, tax, discount share and commission
 *    shrink in proportion, so invoices, courier manifests and later returns only see what is left.
 *  - The package's subtotal, discounts, tax, commission and seller earning shrink by the same amounts.
 *    Its `total` stays what was charged; `cancelledAmount` grows by what the customer paid for the units,
 *    and the courier collects `total − cancelledAmount` on cash on delivery.
 *  - Prepaid: that amount is refunded and added to `refundAmount`, so "refund what's left" stays correct.
 *  - Shipping is not refunded while part of the package still ships; coupon and points shares stay with
 *    the cancelled units (the customer is refunded what they actually paid for them).
 */

export interface CancelLine {
  id: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  taxAmount: number;
  discountAmount: number;
  commissionAmount: number;
}

export interface CancelPackage {
  subtotal: number;
  platformDiscount: number;
  vendorDiscount: number;
  taxTotal: number;
  shippingTotal: number;
  commissionAmount: number;
  vendorEarning: number;
}

export interface LineCut {
  orderItemId: string;
  quantity: number;
  /** What the customer paid for these units (refund amount). */
  amount: number;
  tax: number;
  discount: number;
  commission: number;
}

export interface CancelPlan {
  cuts: LineCut[];
  /** New values for each changed line. */
  lines: { id: string; quantity: number; lineTotal: number; taxAmount: number; discountAmount: number; commissionAmount: number }[];
  /** New package values. */
  pkg: CancelPackage & { commissionRate: number };
  /** Refund / reduction in what the customer pays. */
  amount: number;
  /** Seller earning removed, and its share of the package earning before the cut (for transfer reversal). */
  earningCut: number;
  earningShare: number;
  /** True when no units are left: use the normal full cancellation instead. */
  everything: boolean;
}

/** Keeps the remaining part by rounding, so cut + remaining always equals the original exactly. */
const keep = (value: number, kept: number, total: number) => Math.round((value * kept) / total);

export function planItemCancellation(lines: CancelLine[], pkg: CancelPackage, request: { orderItemId: string; quantity: number }[]): CancelPlan {
  const byId = new Map(lines.map((l) => [l.id, l]));
  const wanted = new Map<string, number>();
  for (const r of request) {
    if (!Number.isInteger(r.quantity) || r.quantity < 1) throw new RangeError('Quantity must be a whole number of at least 1');
    wanted.set(r.orderItemId, (wanted.get(r.orderItemId) ?? 0) + r.quantity);
  }
  if (!wanted.size) throw new RangeError('Choose at least one item');

  const cuts: LineCut[] = [];
  const next: CancelPlan['lines'] = [];
  for (const [id, q] of wanted) {
    const l = byId.get(id);
    if (!l) throw new RangeError('That item is not in this package');
    if (q > l.quantity) throw new RangeError(`Only ${l.quantity} of that item can be cancelled`);
    const left = l.quantity - q;
    const row = {
      id,
      quantity: left,
      lineTotal: keep(l.lineTotal, left, l.quantity),
      taxAmount: keep(l.taxAmount, left, l.quantity),
      discountAmount: keep(l.discountAmount, left, l.quantity),
      commissionAmount: keep(l.commissionAmount, left, l.quantity),
    };
    next.push(row);
    cuts.push({
      orderItemId: id,
      quantity: q,
      amount: l.lineTotal - row.lineTotal,
      tax: l.taxAmount - row.taxAmount,
      discount: l.discountAmount - row.discountAmount,
      commission: l.commissionAmount - row.commissionAmount,
    });
  }

  const remainingUnits = lines.reduce((s, l) => s + l.quantity, 0) - cuts.reduce((s, c) => s + c.quantity, 0);
  const sum = (f: (c: LineCut) => number) => cuts.reduce((s, c) => s + f(c), 0);
  const gross = cuts.reduce((s, c) => s + byId.get(c.orderItemId)!.unitPrice * c.quantity, 0);
  const discountCut = sum((c) => c.discount);
  const taxCut = sum((c) => c.tax);
  const commissionCut = sum((c) => c.commission);
  const amount = sum((c) => c.amount);

  // Split the discount cut the way the package's discount is funded (seller coupon vs marketplace).
  const funded = pkg.platformDiscount + pkg.vendorDiscount;
  const vendorDiscountCut = funded > 0 ? Math.round((discountCut * pkg.vendorDiscount) / funded) : 0;
  const platformDiscountCut = discountCut - vendorDiscountCut;

  // Tax-inclusive prices: the seller's earning doesn't include tax on top. Detect from the lines.
  const inclusive = lines.every((l) => l.lineTotal === l.unitPrice * l.quantity - l.discountAmount);
  const earningCut = gross - vendorDiscountCut - commissionCut + (inclusive ? 0 : taxCut);

  const subtotal = pkg.subtotal - gross;
  const commissionAmount = pkg.commissionAmount - commissionCut;
  return {
    cuts,
    lines: next,
    pkg: {
      subtotal,
      platformDiscount: pkg.platformDiscount - platformDiscountCut,
      vendorDiscount: pkg.vendorDiscount - vendorDiscountCut,
      taxTotal: pkg.taxTotal - taxCut,
      shippingTotal: pkg.shippingTotal,
      commissionAmount,
      vendorEarning: pkg.vendorEarning - earningCut,
      commissionRate: subtotal ? Math.round((commissionAmount / subtotal) * 10_000) / 100 : 0,
    },
    amount,
    earningCut,
    earningShare: pkg.vendorEarning > 0 ? Math.min(1, earningCut / pkg.vendorEarning) : 0,
    everything: remainingUnits === 0,
  };
}

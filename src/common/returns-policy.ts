/**
 * Who pays for a return, and what happens to stock — the business rules, kept pure and tested.
 *
 * Responsibility (decided by an admin; a default is suggested from the reason):
 *  - vendor:          defect, wrong/expired item, poor packaging, wrong listing → the seller's earning is reversed
 *  - customer_policy: change of mind / size within the return policy → the sale is undone like a vendor return,
 *                     and the customer may be charged a deduction (e.g. return shipping)
 *  - courier:         damaged in transit → the marketplace refunds, keeps the seller whole, and claims from the courier
 *  - company:         marketplace error (listing it wrote, duplicate payment…) → the marketplace absorbs it
 *  - customer:        customer damage → the return is rejected (consumer rights still apply; explain why)
 *  - pending:         under investigation; a return can't be completed until this is decided
 */

export const RETURN_REASONS = [
  'defective',
  'damaged',
  'wrong_item',
  'expired',
  'missing_item',
  'not_as_described',
  'quality',
  'size_fit',
  'no_longer_needed',
  'other',
] as const;
export type ReturnReasonKey = (typeof RETURN_REASONS)[number];

export const RESPONSIBILITIES = ['pending', 'vendor', 'customer_policy', 'courier', 'company', 'customer'] as const;
export type Responsibility = (typeof RESPONSIBILITIES)[number];

export const CONDITIONS = ['good', 'damaged', 'expired', 'repairable', 'unsafe', 'missing'] as const;
export type ItemCondition = (typeof CONDITIONS)[number];

export const RESOLUTIONS = ['refund', 'replacement'] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

const SUGGESTED: Record<ReturnReasonKey, Responsibility> = {
  defective: 'vendor',
  wrong_item: 'vendor',
  expired: 'vendor',
  not_as_described: 'vendor',
  quality: 'vendor',
  damaged: 'pending', // packaging (seller) or transit (courier): needs evidence
  missing_item: 'pending', // seller or courier: needs investigation
  size_fit: 'customer_policy',
  no_longer_needed: 'customer_policy',
  other: 'pending',
};
export const suggestedResponsibility = (reason: string): Responsibility =>
  SUGGESTED[reason as ReturnReasonKey] ?? 'pending';

export interface Settlement {
  /** Refund the customer (refund resolution only). */
  refundCustomer: boolean;
  /** Take the returned items' earning (and Route transfer) back from the seller. */
  reverseSeller: boolean;
  /** Seller wasn't at fault: credit back what the reversal took (taxes are still reversed for the returned goods). */
  compensateSeller: boolean;
  /** Open a courier damage claim for the loss. */
  courierClaim: boolean;
  /** Customer deductions (e.g. return shipping) may apply. */
  allowCustomerDeduction: boolean;
}

/** The money movements for a completed return. Throws for combinations that must not be completed. */
export function settle(responsibility: Responsibility, resolution: Resolution): Settlement {
  if (responsibility === 'pending') throw new Error('Decide who is responsible before completing the return');
  if (responsibility === 'customer') throw new Error('A customer-caused return is rejected, not completed');
  const refund = resolution === 'refund';
  const sellerFault = responsibility === 'vendor' || responsibility === 'customer_policy';
  return {
    refundCustomer: refund,
    // A replacement keeps the original sale: nothing is reversed, the seller ships a new unit.
    reverseSeller: refund,
    compensateSeller: refund && !sellerFault,
    courierClaim: responsibility === 'courier',
    allowCustomerDeduction: refund && responsibility === 'customer_policy',
  };
}

/** Only good items go back on sale; everything else is recorded as non-sellable stock or loss. */
export const restocks = (condition: ItemCondition) => condition === 'good';

/** Return windows are in hours so "same day" and "24 hours" policies work (0 = not returnable). */
export function returnDeadline(deliveredAt: Date | null, windowHours: number): Date | null {
  if (!deliveredAt || windowHours <= 0) return null;
  return new Date(deliveredAt.getTime() + windowHours * 3_600_000);
}

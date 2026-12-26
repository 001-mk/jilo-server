/**
 * Marketplace earnings per product, all integers in minor units (paise).
 *
 * Two modes:
 *  - commission: the seller sets the selling price; the marketplace keeps a cut of it.
 *  - markup:     the seller sets what they want to receive; the marketplace adds its margin on top.
 * Three types for either mode: percentage, fixed (per unit) or hybrid (percentage + fixed per unit).
 *
 * Rules exist at four scopes; the most specific active one wins: product > vendor > category > global.
 */

export type CommissionMode = 'commission' | 'markup';
export type CommissionType = 'percentage' | 'fixed' | 'hybrid';
export type CommissionScope = 'product' | 'vendor' | 'category' | 'global';

export interface CommissionRule {
  id: string;
  scope: CommissionScope;
  scopeId: string | null;
  mode: CommissionMode;
  type: CommissionType;
  /** Percent (0–100). Used by percentage and hybrid. */
  rate: number;
  /** Minor units per unit sold. Used by fixed and hybrid. */
  fixedAmount: number;
  isActive: boolean;
}

/** What an order line keeps forever, so later rule changes never touch past orders, refunds or returns. */
export interface CommissionSnapshot {
  ruleId: string | null;
  scope: CommissionScope | 'none';
  mode: CommissionMode;
  type: CommissionType;
  rate: number;
  fixedAmount: number;
}

export const SCOPE_PRIORITY: CommissionScope[] = ['product', 'vendor', 'category', 'global'];

export const NO_COMMISSION: CommissionSnapshot = {
  ruleId: null,
  scope: 'none',
  mode: 'commission',
  type: 'percentage',
  rate: 0,
  fixedAmount: 0,
};

/** Product rule, else vendor, else the product's category (then its parent), else global. */
export function resolveRule(
  rules: CommissionRule[],
  ctx: { productId?: string | null; vendorId: string; categoryIds: string[] },
): CommissionSnapshot {
  const active = rules.filter((r) => r.isActive);
  const pick =
    (ctx.productId && active.find((r) => r.scope === 'product' && r.scopeId === ctx.productId)) ||
    active.find((r) => r.scope === 'vendor' && r.scopeId === ctx.vendorId) ||
    ctx.categoryIds.map((id) => active.find((r) => r.scope === 'category' && r.scopeId === id)).find(Boolean) ||
    active.find((r) => r.scope === 'global');
  return pick
    ? {
        ruleId: pick.id,
        scope: pick.scope,
        mode: pick.mode,
        type: pick.type,
        rate: Number(pick.rate),
        fixedAmount: Number(pick.fixedAmount),
      }
    : NO_COMMISSION;
}

/** The marketplace's amount for one unit priced at `base`. */
export function unitMargin(rule: Pick<CommissionSnapshot, 'type' | 'rate' | 'fixedAmount'>, base: number): number {
  const pct = rule.type === 'fixed' ? 0 : Math.round((base * rule.rate) / 100);
  const fixed = rule.type === 'percentage' ? 0 : rule.fixedAmount;
  return Math.max(0, pct + fixed);
}

/**
 * Customer price for a seller's price. Markup adds the margin; commission leaves the price as is.
 * Never above the MRP (selling above MRP is illegal for packaged goods in India): the margin shrinks instead.
 */
export function customerPrice(vendorPrice: number, rule: CommissionSnapshot, mrp: number | null): number {
  if (rule.mode !== 'markup') return vendorPrice;
  const price = vendorPrice + unitMargin(rule, vendorPrice);
  return mrp && mrp > 0 ? Math.max(vendorPrice, Math.min(price, mrp)) : price;
}

/**
 * Marketplace commission on an order line.
 *  markup:     (customer unit price − seller unit price) × qty
 *  commission: the rule applied to what the line sold for after seller-funded discounts
 * Never more than the line itself.
 */
export function lineCommission(
  rule: CommissionSnapshot,
  line: { unitPrice: number; vendorUnitPrice: number; quantity: number; vendorDiscount: number },
): number {
  const gross = line.unitPrice * line.quantity;
  const sold = Math.max(0, gross - line.vendorDiscount);
  const amount =
    rule.mode === 'markup'
      ? Math.max(0, line.unitPrice - line.vendorUnitPrice) * line.quantity
      : (rule.type === 'fixed' ? 0 : Math.round((sold * rule.rate) / 100)) +
        (rule.type === 'percentage' ? 0 : rule.fixedAmount * line.quantity);
  return Math.min(Math.max(0, amount), sold);
}

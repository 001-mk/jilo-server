import type { ValueTransformer } from 'typeorm';

/**
 * All money in this API is an integer amount in the currency's minor unit
 * (paise for INR), the same convention Razorpay uses. Never store floats.
 */
export const bigintMoney: ValueTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value === null || value === undefined ? value : Number(value)),
};

/** numeric(5,2) percentage columns come back from pg as strings. */
export const numericNumber: ValueTransformer = {
  to: (value?: number | null) => value,
  from: (value?: string | null) => (value === null || value === undefined ? value : Number(value)),
};

/** Integer percentage of an amount, rounded half-up. */
export const percentOf = (amount: number, percent: number): number => Math.round((amount * percent) / 100);

/**
 * Split `total` across `weights` proportionally so the parts add up exactly to `total`
 * (largest-remainder method). Used to spread a platform coupon over vendor orders/items.
 */
export function allocateProportionally(total: number, weights: number[]): number[] {
  const weightSum = weights.reduce((sum, w) => sum + w, 0);
  if (total <= 0 || weightSum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / weightSum);
  const parts = raw.map(Math.floor);
  let remainder = total - parts.reduce((sum, p) => sum + p, 0);
  const order = raw
    .map((value, index) => ({ index, fraction: value - Math.floor(value) }))
    .sort((a, b) => b.fraction - a.fraction);
  for (const { index } of order) {
    if (remainder <= 0) break;
    parts[index] += 1;
    remainder -= 1;
  }
  return parts;
}

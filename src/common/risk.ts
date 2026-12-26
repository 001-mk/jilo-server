/**
 * Order risk score (0–100) from simple, explainable signals. It never blocks a customer on its own:
 * orders scoring REVIEW_AT or more are listed for staff, and high-risk cash-on-delivery orders are
 * held (not sent to sellers) until someone checks them.
 */
export const REVIEW_AT = 40;
export const HOLD_AT = 70;

export interface RiskSignals {
  paymentMethod: 'cod' | 'razorpay';
  /** Order total, paise. */
  total: number;
  accountAgeHours: number;
  emailVerified: boolean;
  /** Placed orders by this account in the last 24 hours (excluding this one). */
  ordersLast24h: number;
  /** Distinct customer accounts that used this phone number in the last 30 days (excluding this one). */
  otherAccountsSamePhone: number;
  /** Cash-on-delivery packages this account refused or returned to origin in the last 90 days. */
  codRefusals: number;
  /** Failed online payment attempts by this account in the last 24 hours. */
  failedPayments24h: number;
  /** Orders from this IP in the last hour (any account). */
  ordersFromIpLastHour: number;
}

const RULES: { reason: string; points: number; hit: (s: RiskSignals) => boolean }[] = [
  { reason: 'High-value cash on delivery', points: 25, hit: (s) => s.paymentMethod === 'cod' && s.total >= 10_000_00 },
  { reason: 'Very high order value', points: 15, hit: (s) => s.total >= 50_000_00 },
  { reason: 'New account (under 24 hours)', points: 15, hit: (s) => s.accountAgeHours < 24 },
  { reason: 'Many orders in 24 hours', points: 20, hit: (s) => s.ordersLast24h >= 4 },
  { reason: 'Phone shared with other accounts', points: 20, hit: (s) => s.otherAccountsSamePhone >= 2 },
  {
    reason: 'Refused cash-on-delivery before',
    points: 30,
    hit: (s) => s.paymentMethod === 'cod' && s.codRefusals >= 1,
  },
  { reason: 'Repeated failed payments', points: 15, hit: (s) => s.failedPayments24h >= 3 },
  { reason: 'Many orders from the same network', points: 15, hit: (s) => s.ordersFromIpLastHour >= 5 },
];

export function scoreRisk(s: RiskSignals): { score: number; reasons: string[] } {
  const hits = RULES.filter((r) => r.hit(s));
  return {
    score: Math.min(
      100,
      hits.reduce((sum, r) => sum + r.points, 0),
    ),
    reasons: hits.map((r) => r.reason),
  };
}

/** Cash-on-delivery orders this risky wait for a staff check before sellers see them. */
export const shouldHold = (score: number, paymentMethod: string) => paymentMethod === 'cod' && score >= HOLD_AT;

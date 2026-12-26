import { OrderStatus, Role, VendorOrderStatus as S } from '../../common/enums.js';

export type StatusActor = 'customer' | 'vendor' | 'admin' | 'system' | 'courier';

const COURIER_FROM = new Set([S.CONFIRMED, S.PROCESSING, S.SHIPPED, S.OUT_FOR_DELIVERY]);
const COURIER_TO = new Set([S.PROCESSING, S.SHIPPED, S.OUT_FOR_DELIVERY, S.DELIVERED, S.RETURNED]);

/** Forward path a courier update walks through, one legal transition at a time. */
const FORWARD = [S.CONFIRMED, S.PROCESSING, S.SHIPPED, S.OUT_FOR_DELIVERY, S.DELIVERED];

/**
 * Courier events can skip states (a "delivered" scan may arrive before "out for delivery").
 * Returns the legal steps from `from` to `to`, or [] if the courier may not make that move.
 */
export function courierPath(from: S, to: S): S[] {
  if (to === S.RETURNED) return from === S.SHIPPED || from === S.OUT_FOR_DELIVERY ? [S.RETURNED] : [];
  const start = FORWARD.indexOf(from);
  const end = FORWARD.indexOf(to);
  if (start === -1 || end <= start) return [];
  return FORWARD.slice(start + 1, end + 1);
}

const TRANSITIONS: Record<S, S[]> = {
  [S.AWAITING_PAYMENT]: [S.PENDING, S.CANCELLED],
  [S.PENDING]: [S.CONFIRMED, S.CANCELLED],
  [S.CONFIRMED]: [S.PROCESSING, S.CANCELLED],
  [S.PROCESSING]: [S.SHIPPED, S.CANCELLED],
  [S.SHIPPED]: [S.OUT_FOR_DELIVERY, S.DELIVERED, S.RETURNED],
  [S.OUT_FOR_DELIVERY]: [S.DELIVERED, S.RETURNED],
  [S.DELIVERED]: [S.RETURNED],
  [S.CANCELLED]: [],
  [S.RETURNED]: [],
};

/** Beyond the state machine, each actor may only make certain moves. */
const ACTOR_RULES: Record<StatusActor, (from: S, to: S) => boolean> = {
  system: (from) => from === S.AWAITING_PAYMENT,
  customer: (from, to) => to === S.CANCELLED && (from === S.PENDING || from === S.CONFIRMED),
  vendor: (from, to) => to !== S.RETURNED && from !== S.AWAITING_PAYMENT,
  admin: (from) => from !== S.AWAITING_PAYMENT,
  courier: (from, to) => COURIER_FROM.has(from) && COURIER_TO.has(to),
};

export function canTransition(actor: StatusActor, from: S, to: S): boolean {
  return TRANSITIONS[from].includes(to) && ACTOR_RULES[actor](from, to);
}

export function actorForRole(role: Role): StatusActor {
  if (role === Role.VENDOR) return 'vendor';
  if (role === Role.ADMIN || role === Role.SUPER_ADMIN || role === Role.SUPPORT) return 'admin';
  return 'customer';
}

/** Statuses after which the goods have left the seller (no stock release on cancel/return). */
export const SHIPPED_STATES = new Set([S.SHIPPED, S.OUT_FOR_DELIVERY, S.DELIVERED, S.RETURNED]);

/** Parent order status follows its vendor orders. */
export function deriveOrderStatus(statuses: S[]): OrderStatus {
  if (statuses.every((s) => s === S.CANCELLED)) return OrderStatus.CANCELLED;
  if (statuses.some((s) => s === S.AWAITING_PAYMENT)) return OrderStatus.PENDING_PAYMENT;
  if (statuses.every((s) => [S.DELIVERED, S.CANCELLED, S.RETURNED].includes(s))) return OrderStatus.COMPLETED;
  if (statuses.every((s) => s === S.PENDING || s === S.CANCELLED)) return OrderStatus.PLACED;
  return OrderStatus.IN_PROGRESS;
}

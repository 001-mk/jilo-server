import type { Role, VendorStatus } from './enums.js';

export interface AuthUser {
  id: string;
  email: string;
  role: Role;
  sessionId: string;
}

export interface VendorContext {
  id: string;
  storeName: string;
  status: VendorStatus;
  commissionRate: number;
  /** The signed-in account owns the store (team members don't). */
  isOwner: boolean;
  /** store.* permissions of the signed-in account in this store. */
  permissions: string[];
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: AuthUser;
      vendor?: VendorContext;
      requestId?: string;
      rawBody?: Buffer;
    }
  }
}

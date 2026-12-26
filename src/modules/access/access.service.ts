import { Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import {
  ALL_PLATFORM,
  ALL_STORE,
  PLATFORM_PERMISSIONS,
  STORE_ROLES,
  SUPER_ADMIN_ROLE_ID,
  SYSTEM_ROLES,
  type PlatformPermission,
  type StorePermission,
  type StoreRole,
} from '../../common/permissions.js';
import type { AuthUser } from '../../common/types.js';

const CACHE_MS = 30_000;
const FALLBACK_ROLE: Partial<Record<Role, string>> = {
  [Role.ADMIN]: SYSTEM_ROLES.admin.id,
  [Role.SUPPORT]: SYSTEM_ROLES.support.id,
};

export interface StoreAccess {
  vendorId: string;
  isOwner: boolean;
  role: 'owner' | StoreRole;
  permissions: StorePermission[];
}

/**
 * Resolves what a signed-in account may do. Staff: the permissions of their staff role (Super Admin
 * accounts always have all of them, so the platform can never be locked out). Sellers: owner = every
 * store permission, team members = their store role. Cached briefly; changes apply within 30 seconds.
 */
@Injectable()
export class AccessService {
  private readonly staffCache = new Map<
    string,
    { at: number; perms: Set<PlatformPermission>; roleId: string | null }
  >();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  invalidate(userId?: string) {
    if (userId) this.staffCache.delete(userId);
    else this.staffCache.clear();
  }

  async staffPermissions(user: Pick<AuthUser, 'id' | 'role'>): Promise<Set<PlatformPermission>> {
    if (user.role === Role.SUPER_ADMIN) return new Set(ALL_PLATFORM);
    if (!STAFF_ROLES.includes(user.role)) return new Set();
    const hit = this.staffCache.get(user.id);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.perms;
    const [row] = (await this.dataSource.query(
      `SELECT r.id, r.permissions FROM users u LEFT JOIN staff_roles r ON r.id = COALESCE(u."staffRoleId", $2::uuid) WHERE u.id = $1`,
      [user.id, FALLBACK_ROLE[user.role] ?? null],
    )) as { id: string | null; permissions: string[] | null }[];
    const perms = new Set((row?.permissions ?? []).filter((p): p is PlatformPermission => p in PLATFORM_PERMISSIONS));
    this.staffCache.set(user.id, { at: Date.now(), perms, roleId: row?.id ?? null });
    return perms;
  }

  async storeAccess(userId: string): Promise<StoreAccess | null> {
    const [owned] = (await this.dataSource.query(`SELECT id FROM vendors WHERE "ownerId" = $1`, [userId])) as {
      id: string;
    }[];
    if (owned) return { vendorId: owned.id, isOwner: true, role: 'owner', permissions: [...ALL_STORE] };
    const [member] = (await this.dataSource.query(`SELECT "vendorId", role FROM vendor_members WHERE "userId" = $1`, [
      userId,
    ])) as {
      vendorId: string;
      role: StoreRole;
    }[];
    if (!member || !STORE_ROLES[member.role]) return null;
    return {
      vendorId: member.vendorId,
      isOwner: false,
      role: member.role,
      permissions: [...STORE_ROLES[member.role].permissions],
    };
  }

  /** For /auth/me: what the panel should show this account. */
  async describe(user: Pick<AuthUser, 'id' | 'role'>) {
    if (user.role === Role.VENDOR) {
      const store = await this.storeAccess(user.id);
      return {
        permissions: store?.permissions ?? [],
        store: store ? { vendorId: store.vendorId, role: store.role } : null,
        staffRole: null,
      };
    }
    const perms = await this.staffPermissions(user);
    const roleId =
      user.role === Role.SUPER_ADMIN ? SUPER_ADMIN_ROLE_ID : (this.staffCache.get(user.id)?.roleId ?? null);
    const [role] = roleId
      ? ((await this.dataSource.query(`SELECT id, name FROM staff_roles WHERE id = $1`, [roleId])) as {
          id: string;
          name: string;
        }[])
      : [];
    return { permissions: [...perms], store: null, staffRole: role ?? null };
  }
}

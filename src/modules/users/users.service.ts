import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, Repository } from 'typeorm';
import { Role, UserStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate } from '../../common/utils/pagination.js';
import { likeTerm, normalizeEmail } from '../../common/utils/text.util.js';
import { Address } from '../addresses/address.entity.js';
import { AuditService } from '../audit/audit.service.js';
import { PasswordService } from '../auth/password.service.js';
import { SessionService } from '../auth/session.service.js';
import { CartItem } from '../cart/entities/cart-item.entity.js';
import { WishlistItem } from '../cart/entities/wishlist-item.entity.js';
import { StorageService } from '../uploads/storage.service.js';
import type {
  AdminUserQueryDto,
  CreateStaffDto,
  UpdateProfileDto,
  UpdateUserRoleDto,
  UpdateUserStatusDto,
} from './dto/users.dto.js';
import { User } from './entities/user.entity.js';

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  async getProfile(id: string): Promise<User> {
    const user = await this.users.findOneBy({ id });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  async updateProfile(id: string, dto: UpdateProfileDto): Promise<User> {
    this.storage.assertOwnUrls([dto.avatarUrl]);
    const { avatarUrl, phone, ...rest } = dto;
    // "" clears the photo or phone number.
    await this.users.update(id, {
      ...rest,
      ...(avatarUrl !== undefined ? { avatarUrl: avatarUrl || null } : {}),
      ...(phone !== undefined ? { phone: phone || null } : {}),
    });
    return this.getProfile(id);
  }

  /** GDPR-style erasure: personal data is wiped, orders are kept (anonymised) for accounting/tax law. */
  async deleteAccount(actor: AuthUser, password: string, req: Request): Promise<void> {
    const user = await this.users
      .createQueryBuilder('user')
      .addSelect('user.passwordHash')
      .where('user.id = :id', { id: actor.id })
      .getOneOrFail();
    if (!(await this.passwords.verify(user.passwordHash, password))) {
      throw new BadRequestException('Password is incorrect');
    }
    if (user.role === Role.VENDOR) {
      throw new BadRequestException('Close your store with support before deleting a vendor account');
    }

    await this.dataSource.transaction(async (manager) => {
      await manager.delete(Address, { userId: user.id });
      await manager.delete(CartItem, { userId: user.id });
      await manager.delete(WishlistItem, { userId: user.id });
      await manager.update(User, user.id, {
        email: `deleted-${user.id}@deleted.invalid`,
        passwordHash: await this.passwords.hash(`${user.id}:${Date.now()}:${Math.random()}`),
        firstName: 'Deleted',
        lastName: null,
        phone: null,
        avatarUrl: null,
        status: UserStatus.DELETED,
      });
    });
    await this.sessions.revokeAllForUser(user.id, 'account_deleted');
    if (user.avatarUrl) await this.storage.delete(user.avatarUrl);
    this.audit.record({ action: 'user.deleted', entityType: 'user', entityId: user.id, req });
  }

  // ---- admin ----

  async list(query: AdminUserQueryDto) {
    const qb = this.users.createQueryBuilder('user');
    if (query.sort === 'oldest') qb.orderBy('user.createdAt', 'ASC');
    else if (query.sort === 'name') qb.orderBy('user.firstName', 'ASC').addOrderBy('user.lastName', 'ASC');
    else if (query.sort === 'last_login') qb.orderBy('user.lastLoginAt', 'DESC', 'NULLS LAST');
    else qb.orderBy('user.createdAt', 'DESC');
    if (query.verified === 'true') qb.andWhere('user.emailVerifiedAt IS NOT NULL');
    if (query.verified === 'false') qb.andWhere('user.emailVerifiedAt IS NULL');
    if (query.role) qb.andWhere('user.role = :role', { role: query.role });
    if (query.status) qb.andWhere('user.status = :status', { status: query.status });
    if (query.search) {
      qb.andWhere('(user.email ILIKE :term OR user.firstName ILIKE :term OR user.lastName ILIKE :term)', {
        term: likeTerm(query.search),
      });
    }
    const [items, total] = await qb.skip(query.skip).take(query.limit).getManyAndCount();
    if (query.role !== Role.CUSTOMER || !items.length) return paginate(items, total, query);
    // Shoppers: add order count, spend and last order for this page in one query.
    const rows = (await this.dataSource.query(
      `SELECT "userId", COUNT(*) FILTER (WHERE status NOT IN ('pending_payment', 'cancelled'))::int AS orders,
              COALESCE(SUM("grandTotal") FILTER (WHERE status NOT IN ('pending_payment', 'cancelled')), 0)::bigint AS spent,
              MAX("createdAt") AS "lastOrderAt"
         FROM orders WHERE "userId" = ANY($1::uuid[]) GROUP BY "userId"`,
      [items.map((u) => u.id)],
    )) as { userId: string; orders: number; spent: string; lastOrderAt: Date | null }[];
    const byUser = new Map(rows.map((r) => [r.userId, r]));
    return paginate(
      items.map((u) => {
        const r = byUser.get(u.id);
        return {
          ...u,
          orders: r ? Number(r.orders) : 0,
          spent: r ? Number(r.spent) : 0,
          lastOrderAt: r?.lastOrderAt ?? null,
        };
      }),
      total,
      query,
    );
  }

  /** Headline numbers for the admin customers page. */
  async customerStats() {
    const [[people], [buyers]] = (await Promise.all([
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE status = 'active')::int AS active,
                COUNT(*) FILTER (WHERE status = 'suspended')::int AS suspended,
                COUNT(*) FILTER (WHERE status = 'deleted')::int AS deleted,
                COUNT(*) FILTER (WHERE "emailVerifiedAt" IS NULL AND status = 'active')::int AS unverified,
                COUNT(*) FILTER (WHERE "createdAt" >= now() - interval '7 days')::int AS "new7Days",
                COUNT(*) FILTER (WHERE "createdAt" >= now() - interval '30 days')::int AS "new30Days"
           FROM users WHERE role = 'customer'`,
      ),
      this.dataSource.query(
        `SELECT COUNT(*) FILTER (WHERE n >= 1)::int AS buyers, COUNT(*) FILTER (WHERE n >= 2)::int AS repeat,
                COALESCE(SUM(spent), 0)::bigint AS spent
           FROM (SELECT o."userId", COUNT(*) AS n, SUM(o."grandTotal") AS spent FROM orders o
                   JOIN users u ON u.id = o."userId" AND u.role = 'customer'
                  WHERE o.status NOT IN ('pending_payment', 'cancelled') GROUP BY o."userId") t`,
      ),
    ])) as Record<string, number | string>[][];
    const n = (v: unknown) => Number(v ?? 0);
    return {
      total: n(people?.total),
      active: n(people?.active),
      suspended: n(people?.suspended),
      deleted: n(people?.deleted),
      unverified: n(people?.unverified),
      new7Days: n(people?.new7Days),
      new30Days: n(people?.new30Days),
      buyers: n(buyers?.buyers),
      repeatBuyers: n(buyers?.repeat),
      averageLifetimeSpend: n(buyers?.buyers) ? Math.round(n(buyers?.spent) / n(buyers?.buyers)) : 0,
    };
  }

  /** One shopper's orders, spend, addresses and engagement (admin customer profile). Amounts in minor units. */
  async customerSummary(id: string) {
    const user = await this.users.findOne({ where: { id }, select: { id: true } });
    if (!user) throw new NotFoundException('User not found');
    const q = <T>(sql: string) => this.dataSource.query(sql, [id]) as Promise<T[]>;
    const [orders, counts, stores, addresses] = await Promise.all([
      q<Record<string, string | number | null>>(
        `SELECT COUNT(*) FILTER (WHERE status NOT IN ('pending_payment', 'cancelled'))::int AS placed,
                COUNT(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
                COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                COALESCE(SUM("grandTotal") FILTER (WHERE status NOT IN ('pending_payment', 'cancelled')), 0)::bigint AS spent,
                COALESCE(SUM("discountTotal") FILTER (WHERE status NOT IN ('pending_payment', 'cancelled')), 0)::bigint AS saved,
                COUNT(*) FILTER (WHERE "paymentMethod" = 'cod' AND status NOT IN ('pending_payment', 'cancelled'))::int AS cod,
                MIN("createdAt") FILTER (WHERE status NOT IN ('pending_payment', 'cancelled')) AS "firstOrderAt",
                MAX("createdAt") FILTER (WHERE status NOT IN ('pending_payment', 'cancelled')) AS "lastOrderAt"
           FROM orders WHERE "userId" = $1`,
      ),
      q<Record<string, number>>(
        `SELECT (SELECT COUNT(*) FROM reviews WHERE "userId" = $1)::int AS reviews,
                (SELECT COUNT(*) FROM blog_comments WHERE "userId" = $1)::int AS comments,
                (SELECT COUNT(*) FROM wishlist_items WHERE "userId" = $1)::int AS wishlist,
                (SELECT COUNT(*) FROM cart_items WHERE "userId" = $1)::int AS cart,
                (SELECT COUNT(*) FROM coupon_redemptions WHERE "userId" = $1)::int AS coupons,
                (SELECT COUNT(*) FROM sessions WHERE "userId" = $1 AND "revokedAt" IS NULL AND "expiresAt" > now())::int AS sessions`,
      ),
      q<{ id: string; storeName: string; orders: number; spent: string }>(
        `SELECT v.id, v."storeName", COUNT(*)::int AS orders, SUM(vo.total - vo."cancelledAmount")::bigint AS spent
           FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" JOIN vendors v ON v.id = vo."vendorId"
          WHERE o."userId" = $1 AND vo.status NOT IN ('cancelled', 'awaiting_payment')
          GROUP BY v.id ORDER BY spent DESC LIMIT 3`,
      ),
      this.dataSource
        .getRepository(Address)
        .find({ where: { userId: id }, order: { isDefault: 'DESC', createdAt: 'DESC' } }),
    ]);
    const o = orders[0] ?? {};
    const placed = Number(o.placed ?? 0);
    return {
      orders: {
        placed,
        completed: Number(o.completed ?? 0),
        cancelled: Number(o.cancelled ?? 0),
        cod: Number(o.cod ?? 0),
        spent: Number(o.spent ?? 0),
        saved: Number(o.saved ?? 0),
        averageOrder: placed ? Math.round(Number(o.spent ?? 0) / placed) : 0,
        firstOrderAt: o.firstOrderAt ?? null,
        lastOrderAt: o.lastOrderAt ?? null,
      },
      engagement: counts[0] ?? {},
      favouriteStores: stores.map((s) => ({
        id: s.id,
        storeName: s.storeName,
        orders: Number(s.orders),
        spent: Number(s.spent),
      })),
      addresses,
    };
  }

  async setStatus(actor: AuthUser, id: string, dto: UpdateUserStatusDto, req: Request): Promise<User> {
    const user = await this.getProfile(id);
    this.assertCanManage(actor, user);
    if (user.status === UserStatus.DELETED) throw new BadRequestException('Deleted accounts cannot be changed');

    await this.users.update(id, { status: dto.status });
    if (dto.status === UserStatus.SUSPENDED) await this.sessions.revokeAllForUser(id, 'suspended');
    this.audit.record({ action: 'admin.user_status', entityType: 'user', entityId: id, metadata: { ...dto }, req });
    return this.getProfile(id);
  }

  async setRole(actor: AuthUser, id: string, dto: UpdateUserRoleDto, req: Request): Promise<User> {
    const user = await this.getProfile(id);
    if (user.id === actor.id) throw new ForbiddenException('You cannot change your own role');
    if (user.role === Role.VENDOR) throw new BadRequestException('Manage vendor accounts through the vendor endpoints');
    // staff.manage can be given to custom roles; Super Admin stays in Super Admin hands.
    if ((dto.role === Role.SUPER_ADMIN || user.role === Role.SUPER_ADMIN) && actor.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Only a Super Admin can grant or remove Super Admin');
    }

    await this.users.update(id, { role: dto.role });
    await this.sessions.revokeAllForUser(id, 'role_changed');
    this.audit.record({
      action: 'admin.user_role',
      entityType: 'user',
      entityId: id,
      metadata: { from: user.role, to: dto.role },
      req,
    });
    return this.getProfile(id);
  }

  async createStaff(dto: CreateStaffDto, req: Request, actor?: AuthUser): Promise<User> {
    if (dto.role === Role.SUPER_ADMIN && actor?.role !== Role.SUPER_ADMIN)
      throw new ForbiddenException('Only a Super Admin can create another Super Admin');
    const email = normalizeEmail(dto.email);
    if (await this.users.exists({ where: { email } })) throw new ConflictException('Email already in use');
    const user = await this.users.save(
      this.users.create({
        email,
        firstName: dto.firstName,
        lastName: dto.lastName ?? null,
        role: dto.role,
        passwordHash: await this.passwords.hash(dto.password),
        passwordChangedAt: new Date(),
        emailVerifiedAt: new Date(),
      }),
    );
    this.audit.record({
      action: 'admin.staff_created',
      entityType: 'user',
      entityId: user.id,
      metadata: { role: dto.role },
      req,
    });
    return this.getProfile(user.id);
  }

  /** Only super admins may act on other staff accounts. */
  private assertCanManage(actor: AuthUser, target: User): void {
    if (target.id === actor.id) throw new ForbiddenException('You cannot change your own account here');
    const targetIsStaff = [Role.SUPPORT, Role.ADMIN, Role.SUPER_ADMIN].includes(target.role);
    if (targetIsStaff && actor.role !== Role.SUPER_ADMIN) {
      throw new ForbiddenException('Only a super admin can manage staff accounts');
    }
  }
}

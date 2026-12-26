import { RouteService } from '../payments/route.service.js';
import { CommissionService } from '../catalog/commission.service.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { Role, VendorStatus } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { decryptField, encryptField } from '../../common/utils/crypto.util.js';
import { paginate } from '../../common/utils/pagination.js';
import { likeTerm, normalizeEmail, uniqueSlug } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { SessionService } from '../auth/session.service.js';
import { MailService } from '../mail/mail.service.js';
import { StorageService } from '../uploads/storage.service.js';
import { User } from '../users/entities/user.entity.js';
import type { AdminVendorQueryDto, ApplyVendorDto, BankAccountDto, UpdateVendorDto } from './vendor.dto.js';
import { Vendor } from './vendor.entity.js';

const PUBLIC_FIELDS = {
  id: true,
  storeName: true,
  slug: true,
  description: true,
  logoUrl: true,
  bannerUrl: true,
  localDeliveryEnabled: true,
  localPincodes: true,
  createdAt: true,
} as const;

/** The parts of a pickup address that count for "did the store move?". */
const ADDRESS_FIELDS = ['line1', 'line2', 'city', 'state', 'postalCode', 'country'] as const;

@Injectable()
export class VendorsService {
  private readonly key: Buffer;
  private readonly defaultCommission: number;

  constructor(
    @InjectRepository(Vendor) private readonly vendors: Repository<Vendor>,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly sessions: SessionService,
    private readonly storage: StorageService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
    private readonly commission: CommissionService,
    private readonly route: RouteService,
  ) {
    this.key = config.get('encryptionKey', { infer: true });
    this.defaultCommission = config.get('commerce', { infer: true }).defaultCommissionRate;
  }

  // ---------- seller onboarding ----------

  async apply(actor: AuthUser, dto: ApplyVendorDto, req: Request): Promise<Vendor> {
    const user = await this.users.findOneByOrFail({ id: actor.id });
    if (user.role !== Role.CUSTOMER) throw new BadRequestException('Only customer accounts can apply to sell');
    if (!user.emailVerifiedAt) throw new BadRequestException('Verify your email address before applying');
    if (await this.vendors.exists({ where: { ownerId: user.id } })) {
      throw new ConflictException('You have already applied. Check your application status.');
    }
    this.storage.assertOwnUrls([dto.logoUrl, dto.bannerUrl]);

    const vendor = await this.vendors.save(
      this.vendors.create({
        ownerId: user.id,
        storeName: dto.storeName,
        slug: uniqueSlug(dto.storeName),
        description: dto.description ?? null,
        logoUrl: dto.logoUrl ?? null,
        bannerUrl: dto.bannerUrl ?? null,
        contactEmail: normalizeEmail(dto.contactEmail),
        contactPhone: dto.contactPhone,
        address: dto.address,
        gstin: dto.gstin ?? null,
        panEncrypted: dto.pan ? encryptField(dto.pan, this.key) : null,
        commissionRate: this.defaultCommission,
        status: VendorStatus.PENDING,
      }),
    );
    this.audit.record({ action: 'vendor.applied', entityType: 'vendor', entityId: vendor.id, req });
    return this.getByOwner(user.id);
  }

  async getById(id: string): Promise<Vendor> {
    const vendor = await this.vendors.findOneBy({ id });
    if (!vendor) throw new NotFoundException('Store not found');
    return vendor;
  }

  async getByOwner(ownerId: string): Promise<Vendor> {
    const vendor = await this.vendors.findOneBy({ ownerId });
    if (!vendor) throw new NotFoundException('You have not applied to sell yet');
    return vendor;
  }

  async update(vendor: VendorContext, dto: UpdateVendorDto): Promise<Vendor> {
    this.storage.assertOwnUrls([dto.logoUrl, dto.bannerUrl]);
    // A live store's legal identity and pickup address change only through an approved profile request.
    if (vendor.status === VendorStatus.APPROVED) {
      const current = await this.vendors.findOneByOrFail({ id: vendor.id });
      const renamed = dto.storeName !== undefined && dto.storeName.trim() !== current.storeName;
      // Compare field by field: an empty line2 may be stored as null, "" or left out, and that is no move.
      const norm = (a: Partial<Record<(typeof ADDRESS_FIELDS)[number], string | null>> | null | undefined) =>
        ADDRESS_FIELDS.map((k) => (a?.[k] ?? '').trim().toLowerCase()).join('\u0001');
      const moved = dto.address !== undefined && norm({ ...current.address, ...dto.address }) !== norm(current.address);
      if (renamed || moved) {
        throw new BadRequestException(
          'Business name and pickup address changes need approval: send a profile change from Request center.',
        );
      }
    }
    const { contactEmail, ...rest } = dto;
    await this.vendors.update(vendor.id, {
      ...rest,
      ...(contactEmail ? { contactEmail: normalizeEmail(contactEmail) } : {}),
    });
    return this.vendors.findOneByOrFail({ id: vendor.id });
  }

  /** Holiday mode on (until a date, max 90 days ahead) or off (until null / in the past). */
  async setHoliday(vendor: VendorContext, until: string | null | undefined, message?: string): Promise<Vendor> {
    const end = until ? new Date(until) : null;
    if (end && end.getTime() > Date.now() + 90 * 24 * 60 * 60 * 1000) {
      throw new BadRequestException('Holiday mode can last at most 90 days');
    }
    const active = end && end.getTime() > Date.now();
    await this.vendors.update(vendor.id, {
      holidayUntil: active ? end : null,
      holidayMessage: active ? (message ?? null) : null,
    });
    return this.vendors.findOneByOrFail({ id: vendor.id });
  }

  /** Pincodes the seller delivers to themselves (needed for local-only products). */
  async setLocalDelivery(vendor: VendorContext, enabled: boolean, pincodes: string[]): Promise<Vendor> {
    const clean = [...new Set(pincodes.map((p) => p.trim()))].sort();
    if (enabled && !clean.length) throw new BadRequestException('Add at least one pincode you deliver to');
    await this.vendors.update(vendor.id, { localDeliveryEnabled: enabled, localPincodes: clean });
    return this.vendors.findOneByOrFail({ id: vendor.id });
  }

  async setBankAccount(vendor: VendorContext, dto: BankAccountDto, req: Request): Promise<Vendor> {
    const current = await this.vendors.findOneByOrFail({ id: vendor.id });
    await this.vendors.update(vendor.id, {
      bankAccountEncrypted: encryptField(JSON.stringify(dto), this.key),
      bankAccountLast4: dto.accountNumber.slice(-4),
      bankAccountUpdatedAt: new Date(),
      // Force a fresh RazorpayX fund account for the new bank details.
      razorpayxFundAccountId: null,
    });
    // Razorpay Route settles to the bank on file: keep it in step.
    void this.route.syncBank(vendor.id);
    // Tell the store owner on their registered email: if this was not them, they can react before the
    // payout cooling-off period ends.
    this.mail.sendGeneric(current.contactEmail, 'Your payout bank account was changed', {
      audience: 'seller',
      title: 'Your payout bank account was changed',
      details: [{ label: 'New account', value: `•••• ${dto.accountNumber.slice(-4)}` }],
      actionUrl: `${this.mail.appUrl('seller')}/store/profile`,
      actionLabel: 'Review in Seller Hub',
      note: 'If you did not make this change, someone may have access to your account: change your password and contact support right away.',
      paragraphs: [
        `The payout bank account for "${current.storeName}" was changed to an account ending in ${dto.accountNumber.slice(-4)}.`,
        'Payouts are paused for 48 hours as a safety measure. If you did not make this change, contact support immediately.',
      ],
    });
    this.audit.record({ action: 'vendor.bank_account_updated', entityType: 'vendor', entityId: vendor.id, req });
    return this.vendors.findOneByOrFail({ id: vendor.id });
  }

  // ---------- public storefront ----------

  async publicGet(slug: string) {
    const vendor = await this.vendors.findOne({
      where: { slug: slug.toLowerCase(), status: VendorStatus.APPROVED },
      select: PUBLIC_FIELDS,
    });
    if (!vendor) throw new NotFoundException('Store not found');
    return vendor;
  }

  // ---------- admin ----------

  async list(query: AdminVendorQueryDto) {
    const qb = this.vendors.createQueryBuilder('vendor');
    if (query.sort === 'oldest') qb.orderBy('vendor.createdAt', 'ASC');
    else if (query.sort === 'name') qb.orderBy('vendor.storeName', 'ASC');
    else if (query.sort === 'commission')
      qb.orderBy('vendor.commissionRate', 'DESC').addOrderBy('vendor.createdAt', 'DESC');
    else qb.orderBy('vendor.createdAt', 'DESC');
    if (query.status) qb.andWhere('vendor.status = :status', { status: query.status });
    if (query.search) {
      qb.andWhere('(vendor.storeName ILIKE :term OR vendor.contactEmail ILIKE :term)', {
        term: likeTerm(query.search),
      });
    }
    const [items, total] = await qb.skip(query.skip).take(query.limit).getManyAndCount();
    return paginate(items, total, query);
  }

  /** Number of stores in each status, for the admin overview tabs. */
  async statusCounts(): Promise<Record<VendorStatus | 'total', number>> {
    const rows = (await this.vendors
      .createQueryBuilder('vendor')
      .select('vendor.status', 'status')
      .addSelect('COUNT(*)::int', 'count')
      .groupBy('vendor.status')
      .getRawMany()) as { status: VendorStatus; count: number }[];
    const counts = { total: 0, pending: 0, approved: 0, rejected: 0, suspended: 0 } as Record<
      VendorStatus | 'total',
      number
    >;
    for (const r of rows) {
      counts[r.status] = Number(r.count);
      counts.total += Number(r.count);
    }
    return counts;
  }

  /** Performance and account facts for one store (admin drawer). Amounts in minor units. */
  async summary(id: string) {
    const vendor = await this.vendors.findOne({ where: { id }, select: { id: true, ownerId: true } });
    if (!vendor) throw new NotFoundException('Vendor not found');
    const q = (sql: string) => this.vendors.manager.query(sql, [id]) as Promise<Record<string, string | null>[]>;
    const [owner, products, lowStock, orders, sales, rating] = await Promise.all([
      this.users.findOne({
        where: { id: vendor.ownerId },
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          phone: true,
          status: true,
          emailVerifiedAt: true,
          lastLoginAt: true,
          mfaEnabledAt: true,
          createdAt: true,
        },
      }),
      q(`SELECT status, COUNT(*)::int AS count FROM products WHERE "vendorId" = $1 GROUP BY status`),
      q(`SELECT COUNT(DISTINCT p.id)::int AS count FROM products p JOIN product_variants v ON v."productId" = p.id
         WHERE p."vendorId" = $1 AND p.status = 'active' AND v."isActive" AND v.stock <= 5`),
      q(
        `SELECT status, COUNT(*)::int AS count, MAX("createdAt") AS last FROM vendor_orders WHERE "vendorId" = $1 GROUP BY status`,
      ),
      q(`SELECT
           COALESCE(SUM(total - "cancelledAmount") FILTER (WHERE status = 'delivered'), 0)::bigint AS "deliveredSales",
           COALESCE(SUM("commissionAmount") FILTER (WHERE status = 'delivered'), 0)::bigint AS commission,
           COALESCE(SUM("vendorEarning") FILTER (WHERE status = 'delivered'), 0)::bigint AS earnings,
           COALESCE(SUM(total - "cancelledAmount") FILTER (WHERE "createdAt" > now() - interval '30 days' AND status NOT IN ('cancelled', 'awaiting_payment')), 0)::bigint AS "last30Sales",
           COUNT(*) FILTER (WHERE "createdAt" > now() - interval '30 days' AND status <> 'awaiting_payment')::int AS "last30Orders",
           COUNT(*) FILTER (WHERE "dispatchLateAt" > now() - interval '90 days')::int AS "late90",
           COUNT(*) FILTER (WHERE "createdAt" > now() - interval '90 days' AND status NOT IN ('awaiting_payment', 'cancelled'))::int AS "orders90"
         FROM vendor_orders WHERE "vendorId" = $1`),
      q(`SELECT COALESCE(SUM("ratingCount"), 0)::int AS reviews,
           CASE WHEN SUM("ratingCount") > 0 THEN ROUND(SUM("ratingAvg" * "ratingCount") / SUM("ratingCount"), 2) END AS average
         FROM products WHERE "vendorId" = $1`),
    ]);

    const byStatus = (rows: Record<string, string | null>[]) =>
      Object.fromEntries(rows.map((r) => [r.status as string, Number(r.count)])) as Record<string, number>;
    const orderStatus = byStatus(orders);
    const placed = Object.entries(orderStatus).reduce((n, [s, c]) => (s === 'awaiting_payment' ? n : n + c), 0);
    const lastOrderAt =
      orders
        .map((r) => r.last)
        .filter((d): d is string => Boolean(d))
        .sort()
        .pop() ?? null;
    const s = sales[0] ?? {};
    return {
      owner: owner
        ? {
            id: owner.id,
            email: owner.email,
            name: [owner.firstName, owner.lastName].filter(Boolean).join(' '),
            phone: owner.phone,
            status: owner.status,
            emailVerified: Boolean(owner.emailVerifiedAt),
            mfaEnabled: Boolean(owner.mfaEnabledAt),
            lastLoginAt: owner.lastLoginAt,
            createdAt: owner.createdAt,
          }
        : null,
      products: { byStatus: byStatus(products), lowStock: Number(lowStock[0]?.count ?? 0) },
      orders: {
        byStatus: orderStatus,
        total: placed,
        lastOrderAt,
        cancellationRate: placed ? Math.round(((orderStatus.cancelled ?? 0) / placed) * 1000) / 10 : 0,
        returnRate: placed ? Math.round(((orderStatus.returned ?? 0) / placed) * 1000) / 10 : 0,
        lateDispatches90d: Number(s.late90 ?? 0),
        lateDispatchRate: Number(s.orders90) ? Math.round((Number(s.late90 ?? 0) / Number(s.orders90)) * 1000) / 10 : 0,
      },
      sales: {
        delivered: Number(s.deliveredSales ?? 0),
        commission: Number(s.commission ?? 0),
        earnings: Number(s.earnings ?? 0),
        last30Days: Number(s.last30Sales ?? 0),
        last30DaysOrders: Number(s.last30Orders ?? 0),
      },
      rating: {
        average: rating[0]?.average !== null && rating[0]?.average !== undefined ? Number(rating[0].average) : null,
        reviews: Number(rating[0]?.reviews ?? 0),
      },
    };
  }

  async get(id: string): Promise<Vendor> {
    const vendor = await this.vendors.findOneBy({ id });
    if (!vendor) throw new NotFoundException('Vendor not found');
    return vendor;
  }

  /** Decrypted payout details for admins processing a payout. Every read is audited. */
  async revealPayoutDetails(id: string, req: Request) {
    const vendor = await this.vendors.findOne({
      where: { id },
      select: { id: true, storeName: true, bankAccountEncrypted: true, panEncrypted: true, gstin: true },
    });
    if (!vendor) throw new NotFoundException('Vendor not found');
    this.audit.record({ action: 'admin.vendor_payout_details_viewed', entityType: 'vendor', entityId: id, req });
    return {
      id: vendor.id,
      storeName: vendor.storeName,
      gstin: vendor.gstin,
      pan: vendor.panEncrypted ? decryptField(vendor.panEncrypted, this.key) : null,
      bankAccount: vendor.bankAccountEncrypted
        ? (JSON.parse(decryptField(vendor.bankAccountEncrypted, this.key)) as BankAccountDto)
        : null,
    };
  }

  async approve(actor: AuthUser, id: string, req: Request): Promise<Vendor> {
    const vendor = await this.get(id);
    if (![VendorStatus.PENDING, VendorStatus.REJECTED, VendorStatus.SUSPENDED].includes(vendor.status)) {
      throw new BadRequestException('Vendor is already approved');
    }
    await this.vendors.manager.transaction(async (manager) => {
      await manager.update(Vendor, id, {
        status: VendorStatus.APPROVED,
        statusReason: null,
        approvedAt: vendor.approvedAt ?? new Date(),
        approvedById: vendor.approvedById ?? actor.id,
      });
      await manager.update(User, vendor.ownerId, { role: Role.VENDOR });
    });
    // Role is read from the DB on every request, so the owner gets vendor access immediately.
    this.notify(vendor, 'approved');
    this.audit.record({ action: 'admin.vendor_approved', entityType: 'vendor', entityId: id, req });
    return this.get(id);
  }

  async reject(id: string, reason: string | undefined, req: Request): Promise<Vendor> {
    const vendor = await this.get(id);
    if (vendor.status !== VendorStatus.PENDING)
      throw new BadRequestException('Only pending applications can be rejected');
    await this.vendors.update(id, { status: VendorStatus.REJECTED, statusReason: reason ?? null });
    this.notify(vendor, 'rejected', reason);
    this.audit.record({
      action: 'admin.vendor_rejected',
      entityType: 'vendor',
      entityId: id,
      metadata: { reason },
      req,
    });
    return this.get(id);
  }

  async suspend(id: string, reason: string | undefined, req: Request): Promise<Vendor> {
    const vendor = await this.get(id);
    if (vendor.status !== VendorStatus.APPROVED)
      throw new BadRequestException('Only approved vendors can be suspended');
    await this.vendors.update(id, { status: VendorStatus.SUSPENDED, statusReason: reason ?? null });
    await this.sessions.revokeAllForUser(vendor.ownerId, 'vendor_suspended');
    this.notify(vendor, 'suspended', reason);
    this.audit.record({
      action: 'admin.vendor_suspended',
      entityType: 'vendor',
      entityId: id,
      metadata: { reason },
      req,
    });
    return this.get(id);
  }

  /** A seller-level percentage commission rule (product rules still take priority). */
  async setCommission(id: string, commissionRate: number, req: Request): Promise<Vendor> {
    await this.get(id);
    await this.commission.save(
      {
        scope: 'vendor',
        scopeId: id,
        mode: 'commission',
        type: 'percentage',
        rate: commissionRate,
        fixedAmount: 0,
        isActive: true,
      },
      req,
    );
    this.audit.record({
      action: 'admin.vendor_commission',
      entityType: 'vendor',
      entityId: id,
      metadata: { commissionRate },
      req,
    });
    return this.get(id);
  }

  private notify(vendor: Vendor, status: string, reason?: string): void {
    this.mail.sendVendorStatus(vendor.contactEmail, vendor.storeName, status, reason);
  }
}

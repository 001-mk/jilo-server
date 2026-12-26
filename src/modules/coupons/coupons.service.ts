import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Brackets, EntityManager, IsNull, Repository } from 'typeorm';
import { CouponType } from '../../common/enums.js';
import { CouponRedemption } from './coupon-redemption.entity.js';
import { Coupon } from './coupon.entity.js';
import type { CreateCouponDto, UpdateCouponDto } from './coupon.dto.js';

@Injectable()
export class CouponsService {
  constructor(@InjectRepository(Coupon) private readonly coupons: Repository<Coupon>) {}

  /** Checks everything except cart-dependent rules (minimum order, eligible items). */
  async findUsable(code: string, userId: string, manager: EntityManager = this.coupons.manager): Promise<Coupon> {
    const coupon = await manager.findOneBy(Coupon, { code: code.trim().toUpperCase(), isActive: true });
    const now = new Date();
    if (!coupon || (coupon.startsAt && coupon.startsAt > now) || (coupon.endsAt && coupon.endsAt < now)) {
      throw new BadRequestException('This coupon is not valid');
    }
    if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
      throw new BadRequestException('This coupon has been fully redeemed');
    }
    if (coupon.perUserLimit !== null) {
      const used = await manager.countBy(CouponRedemption, { couponId: coupon.id, userId });
      if (used >= coupon.perUserLimit) throw new BadRequestException('You have already used this coupon');
    }
    return coupon;
  }

  /** Must run inside the checkout transaction. The conditional increment closes the race on usageLimit. */
  async redeem(manager: EntityManager, coupon: Coupon, userId: string, orderId: string, discountAmount: number) {
    const result = await manager
      .createQueryBuilder()
      .update(Coupon)
      .set({ usedCount: () => '"usedCount" + 1' })
      .where('id = :id', { id: coupon.id })
      .andWhere('("usageLimit" IS NULL OR "usedCount" < "usageLimit")')
      .execute();
    if (!result.affected) throw new BadRequestException('This coupon has been fully redeemed');
    await manager.insert(CouponRedemption, { couponId: coupon.id, userId, orderId, discountAmount });
  }

  /** Gives the use back when an order is cancelled before anything shipped. */
  async release(manager: EntityManager, orderId: string): Promise<void> {
    const redemption = await manager.findOneBy(CouponRedemption, { orderId });
    if (!redemption) return;
    await manager.delete(CouponRedemption, { id: redemption.id });
    await manager
      .createQueryBuilder()
      .update(Coupon)
      .set({ usedCount: () => 'GREATEST("usedCount" - 1, 0)' })
      .where('id = :id', { id: redemption.couponId })
      .execute();
  }

  // ---------- management (vendorId null = platform coupon) ----------

  list(vendorId: string | null) {
    return this.coupons.find({ where: { vendorId: vendorId ?? IsNull() }, order: { createdAt: 'DESC' } });
  }

  /**
   * Codes a shopper may see right now: public, active, within dates and not used up.
   * With a vendorId: platform-wide offers plus that seller's own; without: platform-wide only.
   */
  async publicOffers(vendorId?: string) {
    const now = new Date();
    const qb = this.coupons
      .createQueryBuilder('c')
      .where('c.isActive AND c.isPublic')
      .andWhere('(c.startsAt IS NULL OR c.startsAt <= :now) AND (c.endsAt IS NULL OR c.endsAt >= :now)', { now })
      .andWhere('(c.usageLimit IS NULL OR c.usedCount < c.usageLimit)')
      .andWhere(
        new Brackets((w) => {
          w.where('c.vendorId IS NULL');
          if (vendorId) w.orWhere('c.vendorId = :vendorId', { vendorId });
        }),
      )
      .orderBy('c.vendorId', 'DESC', 'NULLS LAST')
      .addOrderBy('c.value', 'DESC')
      .limit(20);
    const items = await qb.getMany();
    return items.map((c) => ({
      code: c.code,
      description: c.description,
      type: c.type,
      value: c.value,
      minOrderAmount: c.minOrderAmount,
      maxDiscountAmount: c.maxDiscountAmount,
      endsAt: c.endsAt,
      scope: c.vendorId ? ('store' as const) : ('platform' as const),
    }));
  }

  async create(vendorId: string | null, createdById: string, dto: CreateCouponDto): Promise<Coupon> {
    this.validate(dto);
    if (await this.coupons.exists({ where: { code: dto.code } })) {
      throw new ConflictException('A coupon with this code already exists');
    }
    return this.coupons.save(
      this.coupons.create({
        ...dto,
        description: dto.description ?? null,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
        vendorId,
        createdById,
      }),
    );
  }

  async update(vendorId: string | null, id: string, dto: UpdateCouponDto): Promise<Coupon> {
    const coupon = await this.get(vendorId, id);
    const merged = { ...coupon, ...dto } as CreateCouponDto;
    this.validate(merged);
    if (dto.code && dto.code !== coupon.code && (await this.coupons.exists({ where: { code: dto.code } }))) {
      throw new ConflictException('A coupon with this code already exists');
    }
    await this.coupons.update(coupon.id, {
      ...dto,
      // null clears the date (new Date(null) would be 1970).
      ...(dto.startsAt !== undefined ? { startsAt: dto.startsAt ? new Date(dto.startsAt) : null } : {}),
      ...(dto.endsAt !== undefined ? { endsAt: dto.endsAt ? new Date(dto.endsAt) : null } : {}),
    });
    return this.get(vendorId, id);
  }

  async remove(vendorId: string | null, id: string): Promise<void> {
    const coupon = await this.get(vendorId, id);
    // Keep used coupons for order history; just switch them off.
    if (coupon.usedCount > 0) await this.coupons.update(coupon.id, { isActive: false });
    else await this.coupons.delete(coupon.id);
  }

  private async get(vendorId: string | null, id: string): Promise<Coupon> {
    const coupon = await this.coupons.findOneBy({ id, vendorId: vendorId ?? IsNull() });
    if (!coupon) throw new NotFoundException('Coupon not found');
    return coupon;
  }

  private validate(dto: Pick<CreateCouponDto, 'type' | 'value' | 'startsAt' | 'endsAt'>): void {
    if (dto.type === CouponType.PERCENTAGE && dto.value > 100) {
      throw new BadRequestException('A percentage coupon cannot exceed 100');
    }
    if (dto.startsAt && dto.endsAt && new Date(dto.startsAt) >= new Date(dto.endsAt)) {
      throw new BadRequestException('endsAt must be after startsAt');
    }
  }
}

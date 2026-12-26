import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  UpdateDateColumn,
} from 'typeorm';
import { CouponType } from '../../common/enums.js';
import { bigintMoney } from '../../common/utils/money.js';
import { Vendor } from '../vendors/vendor.entity.js';

/**
 * vendorId = null → platform coupon (discount funded by the platform, applies to the whole cart).
 * vendorId set   → vendor coupon (funded by that vendor, applies only to their items).
 */
@Entity('coupons')
export class Coupon {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Stored upper-case; lookups are case-insensitive by normalising input. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40 })
  code: string;

  @Column({ type: 'varchar', length: 255, nullable: true })
  description: string | null;

  @Column({ type: 'enum', enum: CouponType })
  type: CouponType;

  /** Percentage (1-100) or a fixed amount in minor units. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  value: number;

  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  minOrderAmount: number;

  @Column({ type: 'bigint', nullable: true, transformer: bigintMoney })
  maxDiscountAmount: number | null;

  @Column({ type: 'timestamptz', nullable: true })
  startsAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  endsAt: Date | null;

  @Column({ type: 'int', nullable: true })
  usageLimit: number | null;

  @Column({ type: 'int', nullable: true, default: 1 })
  perUserLimit: number | null;

  @Column({ type: 'int', default: 0 })
  usedCount: number;

  @Column({ type: 'boolean', default: true })
  isActive: boolean;

  /** Advertised on product pages and the offers list. Off = a private code (influencers, support). */
  @Column({ type: 'boolean', default: false })
  isPublic: boolean;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  vendorId: string | null;

  @ManyToOne(() => Vendor, { onDelete: 'CASCADE', nullable: true })
  @JoinColumn({ name: 'vendorId' })
  vendor: Relation<Vendor> | null;

  @Column({ type: 'uuid', nullable: true })
  createdById: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

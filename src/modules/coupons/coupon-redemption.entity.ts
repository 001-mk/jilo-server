import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
} from 'typeorm';
import { bigintMoney } from '../../common/utils/money.js';
import { Coupon } from './coupon.entity.js';

@Entity('coupon_redemptions')
@Index(['couponId', 'userId'])
export class CouponRedemption {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  couponId: string;

  @ManyToOne(() => Coupon, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'couponId' })
  coupon: Relation<Coupon>;

  @Column({ type: 'uuid' })
  userId: string;

  @Index({ unique: true })
  @Column({ type: 'uuid' })
  orderId: string;

  @Column({ type: 'bigint', transformer: bigintMoney })
  discountAmount: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

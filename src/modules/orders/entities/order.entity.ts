import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToMany,
  PrimaryGeneratedColumn,
  type Relation,
  UpdateDateColumn,
} from 'typeorm';
import { OrderStatus, PaymentMethod, PaymentStatus } from '../../../common/enums.js';
import { bigintMoney } from '../../../common/utils/money.js';
import type { AddressSnapshot } from '../../addresses/address.entity.js';
import { User } from '../../users/entities/user.entity.js';
import { VendorOrder } from './vendor-order.entity.js';

/** One customer checkout. Split into one VendorOrder per seller. Amounts in minor units. */
@Entity('orders')
@Index(['userId', 'createdAt'])
export class Order {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 32 })
  orderNumber: string;

  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'userId' })
  user: Relation<User>;

  @Index()
  @Column({ type: 'enum', enum: OrderStatus })
  status: OrderStatus;

  @Column({ type: 'enum', enum: PaymentMethod })
  paymentMethod: PaymentMethod;

  @Index()
  @Column({ type: 'enum', enum: PaymentStatus, default: PaymentStatus.PENDING })
  paymentStatus: PaymentStatus;

  @Column({ type: 'char', length: 3 })
  currency: string;

  @Column({ type: 'bigint', transformer: bigintMoney })
  subtotal: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  discountTotal: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  taxTotal: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  shippingTotal: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  grandTotal: number;

  @Column({ type: 'boolean' })
  pricesIncludeTax: boolean;

  @Column({ type: 'uuid', nullable: true })
  couponId: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  couponCode: string | null;

  @Column({ type: 'jsonb' })
  shippingAddress: AddressSnapshot;

  @Column({ type: 'varchar', length: 254 })
  contactEmail: string;

  @Column({ type: 'varchar', length: 500, nullable: true })
  notes: string | null;

  /** Online orders not paid by this time are cancelled and their stock released. */
  @Index()
  @Column({ type: 'timestamptz', nullable: true })
  paymentDueAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  placedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  /** 0–100 from simple fraud signals at checkout (see common/risk.ts); 40+ is listed for review. */
  @Column({ type: 'smallint', default: 0 })
  riskScore: number;

  @Column({ type: 'text', array: true, default: () => "'{}'" })
  riskReasons: string[];

  @Column({ type: 'timestamptz', nullable: true })
  riskReviewedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  riskReviewedById: string | null;

  @Column({ type: 'varchar', length: 45, nullable: true, select: false })
  clientIp: string | null;

  @OneToMany(() => VendorOrder, (vendorOrder) => vendorOrder.order, { cascade: ['insert'] })
  vendorOrders: Relation<VendorOrder[]>;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

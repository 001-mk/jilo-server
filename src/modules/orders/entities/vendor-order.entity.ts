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
  VersionColumn,
} from 'typeorm';
import { RefundStatus, VendorOrderStatus } from '../../../common/enums.js';
import { bigintMoney, numericNumber } from '../../../common/utils/money.js';
import { Vendor } from '../../vendors/vendor.entity.js';
import { Order } from './order.entity.js';
import { OrderItem } from './order-item.entity.js';

/**
 * One seller's share of an order: fulfilled, tracked and paid out independently.
 * vendorEarning = subtotal - vendorDiscount - commission + shipping (+ tax when prices exclude tax).
 */
@Entity('vendor_orders')
@Index(['vendorId', 'status', 'createdAt'])
export class VendorOrder {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40 })
  vendorOrderNumber: string;

  @Index()
  @Column({ type: 'uuid' })
  orderId: string;

  @ManyToOne(() => Order, (order) => order.vendorOrders, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'orderId' })
  order: Relation<Order>;

  @Column({ type: 'uuid' })
  vendorId: string;

  @ManyToOne(() => Vendor, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'vendorId' })
  vendor: Relation<Vendor>;

  @Column({ type: 'enum', enum: VendorOrderStatus })
  status: VendorOrderStatus;

  @Column({ type: 'bigint', transformer: bigintMoney })
  subtotal: number;

  /** Share of a platform coupon (funded by the platform). */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  platformDiscount: number;

  /** Vendor coupon discount (funded by the vendor). */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  vendorDiscount: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  taxTotal: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  shippingTotal: number;

  /** What the customer pays for this vendor's part. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  total: number;

  @Column({ type: 'numeric', precision: 5, scale: 2, transformer: numericNumber })
  commissionRate: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  commissionAmount: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  vendorEarning: number;

  /** A ₹0 package shipping a replacement for a return (no invoice, no payout, no commission). */
  @Column({ type: 'uuid', nullable: true })
  replacementForReturnId: string | null;

  /** courier (Shiprocket / seller's courier) or local (seller's own or a local delivery partner). */
  @Column({ type: 'varchar', length: 10, default: 'courier' })
  deliveryMode: 'courier' | 'local';

  @Column({ type: 'uuid', nullable: true })
  deliveryPartnerId: string | null;

  /** Cash-on-delivery money handed over by the courier (reconciliation). */
  @Column({ type: 'timestamptz', nullable: true })
  codRemittedAt: Date | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  codRemittanceRef: string | null;

  /** Local delivery: code the customer gives the rider. Never returned by default (select: false). */
  @Column({ type: 'varchar', length: 6, nullable: true, select: false })
  deliveryOtp: string | null;

  /** How delivery was confirmed: otp | courier | override. */
  @Column({ type: 'varchar', length: 20, nullable: true })
  deliveryProof: string | null;

  /** Set by the daily job when the package wasn't shipped within the dispatch window. */
  @Column({ type: 'timestamptz', nullable: true })
  dispatchLateAt: Date | null;

  /** Set when staff were alerted that the seller has not accepted the order in time. */
  @Column({ type: 'timestamptz', nullable: true })
  acceptanceEscalatedAt: Date | null;

  /** GST TCS withheld from the seller when delivered (minor units; 0 when withholding is off). */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  tcsAmount: number;

  /** Income-tax TDS (194-O) withheld from the seller when delivered (minor units). */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  tdsAmount: number;

  @Column({ type: 'enum', enum: RefundStatus, default: RefundStatus.NONE })
  refundStatus: RefundStatus;

  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  refundAmount: number;

  /**
   * Value of units cancelled before shipping (what the customer paid for them). `total` stays what was
   * charged; the package now costs `total - cancelledAmount` and the courier collects that on COD.
   */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  cancelledAmount: number;

  @Column({ type: 'varchar', length: 100, nullable: true })
  refundReference: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  carrier: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  trackingNumber: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  deliveredAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  cancelledAt: Date | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  cancelReason: string | null;

  @OneToMany(() => OrderItem, (item) => item.vendorOrder, { cascade: ['insert'] })
  items: Relation<OrderItem[]>;

  /** Optimistic locking: concurrent status changes cannot silently overwrite each other. */
  @VersionColumn()
  version: number;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

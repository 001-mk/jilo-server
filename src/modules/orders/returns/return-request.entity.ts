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
import { RefundStatus } from '../../../common/enums.js';
import type { ItemCondition, Resolution, Responsibility } from '../../../common/returns-policy.js';
import { bigintMoney } from '../../../common/utils/money.js';
import { VendorOrder } from '../entities/vendor-order.entity.js';

export enum ReturnStatus {
  /** Waiting for the seller (auto-approved after RETURN_AUTO_APPROVE_HOURS). */
  REQUESTED = 'requested',
  /** Seller (or admin) agreed; the customer sends the items back. */
  APPROVED = 'approved',
  REJECTED = 'rejected',
  /** Items are back with the seller: refund issued, earning reversed. Final. */
  RECEIVED = 'received',
  CANCELLED = 'cancelled',
}

export enum ReturnReason {
  DEFECTIVE = 'defective',
  EXPIRED = 'expired',
  MISSING_ITEM = 'missing_item',
  DAMAGED = 'damaged',
  WRONG_ITEM = 'wrong_item',
  NOT_AS_DESCRIBED = 'not_as_described',
  SIZE_FIT = 'size_fit',
  QUALITY = 'quality',
  NO_LONGER_NEEDED = 'no_longer_needed',
  OTHER = 'other',
}

export interface ReturnLine {
  orderItemId: string;
  productId: string;
  variantId: string;
  productName: string;
  variantTitle: string;
  imageUrl: string | null;
  quantity: number;
  /** Refund for this line: its share of the paid line total (minor units). */
  amount: number;
}

/** A customer's request to send back some or all items of one seller's package. */
@Entity('return_requests')
@Index(['vendorId', 'status', 'createdAt'])
@Index(['userId', 'createdAt'])
@Index(['status', 'createdAt'])
export class ReturnRequest {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40 })
  returnNumber: string;

  @Index()
  @Column({ type: 'uuid' })
  vendorOrderId: string;

  @ManyToOne(() => VendorOrder, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'vendorOrderId' })
  vendorOrder: Relation<VendorOrder>;

  @Column({ type: 'uuid' })
  orderId: string;

  @Column({ type: 'uuid' })
  userId: string;

  @Column({ type: 'uuid' })
  vendorId: string;

  @Column({ type: 'enum', enum: ReturnStatus, default: ReturnStatus.REQUESTED })
  status: ReturnStatus;

  @Column({ type: 'enum', enum: ReturnReason })
  reason: ReturnReason;

  @Column({ type: 'varchar', length: 1000, default: '' })
  comment: string;

  /** Photos of the problem (uploaded through /uploads/images/returns). */
  @Column({ type: 'jsonb', default: () => "'[]'" })
  images: string[];

  @Column({ type: 'jsonb' })
  items: ReturnLine[];

  /** Sum of the lines' amounts (minor units). */
  @Column({ type: 'bigint', transformer: bigintMoney })
  refundAmount: number;

  /** Seller's or admin's reason for rejecting, or note when approving/receiving. */
  @Column({ type: 'varchar', length: 500, nullable: true })
  decisionNote: string | null;

  /** Customer disagreed with a rejection: an admin makes the final call. */
  @Column({ type: 'boolean', default: false })
  escalated: boolean;

  @Column({ type: 'varchar', length: 500, nullable: true })
  escalationNote: string | null;

  @Column({ type: 'enum', enum: RefundStatus, default: RefundStatus.NONE })
  refundStatus: RefundStatus;

  /** Razorpay refund id, or the bank/UPI reference of a manual (cash on delivery) refund. */
  @Index()
  @Column({ type: 'varchar', length: 120, nullable: true })
  refundReference: string | null;

  /** refund | replacement (what the customer asked for; replacement keeps the original payment). */
  @Column({ type: 'varchar', length: 12, default: 'refund' })
  resolution: Resolution;

  /** Who bears the loss (see common/returns-policy.ts). Suggested from the reason, decided by an admin. */
  @Column({ type: 'varchar', length: 16, default: 'pending' })
  responsibility: Responsibility;

  /** Items' value before any customer deduction (minor units). refundAmount is what is actually refunded. */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  grossAmount: number;

  /** Charged to the customer (e.g. return shipping), only for policy returns. */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  customerDeduction: number;

  /** Agreed penalty charged to the seller's earnings (e.g. return shipping for a defect). */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  vendorPenalty: number;

  /** Inspection result when the items came back. */
  @Column({ type: 'varchar', length: 12, nullable: true })
  inspectionCondition: ItemCondition | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  inspectionNote: string | null;

  /** The ₹0 package that ships the replacement. */
  @Column({ type: 'uuid', nullable: true })
  replacementVendorOrderId: string | null;

  /** Reverse pickup: not_required | pending | scheduled | picked_up | delivered. */
  @Column({ type: 'boolean', default: true })
  pickupRequired: boolean;

  @Column({ type: 'varchar', length: 12, default: 'pending' })
  pickupStatus: string;

  @Column({ type: 'varchar', length: 60, nullable: true })
  pickupCarrier: string | null;

  @Column({ type: 'varchar', length: 60, nullable: true })
  pickupAwb: string | null;

  /** Items received back into sellable stock. */
  @Column({ type: 'boolean', default: false })
  restocked: boolean;

  @Column({ type: 'timestamptz', nullable: true })
  decidedAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  receivedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

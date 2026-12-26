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
import { bigintMoney } from '../../common/utils/money.js';
import { Vendor } from '../vendors/vendor.entity.js';

export enum PayoutState {
  /** Created; manual payouts wait here for finance to transfer and mark them paid. */
  PENDING = 'pending',
  /** Sent to RazorpayX, waiting for the bank. */
  PROCESSING = 'processing',
  PAID = 'paid',
  /** Failed, rejected or reversed: the amount was credited back to the vendor balance. */
  FAILED = 'failed',
  CANCELLED = 'cancelled',
}

export enum PayoutMode {
  MANUAL = 'manual',
  RAZORPAYX = 'razorpayx',
}

@Entity('payouts')
@Index(['vendorId', 'createdAt'])
@Index(['status'])
export class Payout {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  vendorId: string;

  @ManyToOne(() => Vendor, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'vendorId' })
  vendor: Relation<Vendor>;

  @Column({ type: 'bigint', transformer: bigintMoney })
  amount: number;

  @Column({ type: 'char', length: 3 })
  currency: string;

  @Column({ type: 'enum', enum: PayoutState, default: PayoutState.PENDING })
  status: PayoutState;

  @Column({ type: 'enum', enum: PayoutMode })
  mode: PayoutMode;

  /** RazorpayX payout id (pout_...). */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40, nullable: true })
  providerPayoutId: string | null;

  /** Bank UTR / transfer reference. */
  @Column({ type: 'varchar', length: 100, nullable: true })
  reference: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  failureReason: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note: string | null;

  @Column({ type: 'uuid' })
  requestedById: string;

  @Column({ type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  /** Large payouts need a second finance person: not_required | pending | approved. */
  @Column({ type: 'varchar', length: 12, default: 'not_required' })
  approvalStatus: 'not_required' | 'pending' | 'approved';

  @Column({ type: 'uuid', nullable: true })
  approvedById: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  approvedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

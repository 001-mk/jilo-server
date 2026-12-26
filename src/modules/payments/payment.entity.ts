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
import { PaymentRecordStatus } from '../../common/enums.js';
import { bigintMoney } from '../../common/utils/money.js';
import { Order } from '../orders/entities/order.entity.js';

@Entity('payments')
export class Payment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  orderId: string;

  @ManyToOne(() => Order, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'orderId' })
  order: Relation<Order>;

  @Column({ type: 'varchar', length: 20 })
  provider: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64 })
  providerOrderId: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 64, nullable: true })
  providerPaymentId: string | null;

  @Column({ type: 'bigint', transformer: bigintMoney })
  amount: number;

  @Column({ type: 'char', length: 3 })
  currency: string;

  @Column({ type: 'enum', enum: PaymentRecordStatus, default: PaymentRecordStatus.CREATED })
  status: PaymentRecordStatus;

  @Column({ type: 'varchar', length: 255, nullable: true })
  failureReason: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  capturedAt: Date | null;

  /** Razorpay's fee and the GST on it (paise), from the captured payment: the real cost of collecting. */
  @Column({ type: 'bigint', nullable: true, transformer: bigintMoney })
  fee: number | null;

  @Column({ type: 'bigint', nullable: true, transformer: bigintMoney })
  feeTax: number | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

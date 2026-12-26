import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
} from 'typeorm';
import { bigintMoney } from '../../common/utils/money.js';
import { Vendor } from '../vendors/vendor.entity.js';

export enum LedgerEntryType {
  /** Vendor earning for a delivered order (credit). Available after the hold period. */
  SALE = 'sale',
  /** Order returned after delivery: the earning is taken back (debit). */
  RETURN = 'return',
  /** Money sent to the vendor's bank (debit). */
  PAYOUT = 'payout',
  /** Payout failed or was reversed by the bank: money goes back to the balance (credit). */
  PAYOUT_REVERSAL = 'payout_reversal',
  /** Manual correction by finance staff (credit or debit, reason required). */
  ADJUSTMENT = 'adjustment',
  /** GST TCS (CGST Act s.52) the marketplace collects on the seller's taxable supplies (debit, at delivery). */
  TCS = 'tcs',
  /** TCS given back because the goods were returned (credit). */
  TCS_REVERSAL = 'tcs_reversal',
  /** Income-tax TDS (s.194-O) the marketplace deducts from the seller's sale (debit, at delivery). */
  TDS = 'tds',
  /** TDS given back because the goods were returned (credit). */
  TDS_REVERSAL = 'tds_reversal',
  /** Paid to the seller by Razorpay Route instead of a payout (debit, at delivery). */
  ROUTE_TRANSFER = 'route_transfer',
  /** Route transfer reversed back to the marketplace on a return (credit). */
  ROUTE_REVERSAL = 'route_reversal',
  /** Route transfer that couldn't be reversed on a cancellation: the seller owes it (debit). */
  ROUTE_RECOVERY = 'route_recovery',
  /** The seller wasn't at fault for a return (courier / marketplace): their reversed earning is paid back (credit). */
  COMPENSATION = 'compensation',
  /** Agreed penalty for a seller-caused return, e.g. return shipping (debit). */
  PENALTY = 'penalty',
  /** A card chargeback the marketplace lost, recovered from the seller responsible. */
  CHARGEBACK = 'chargeback',
  /** Sponsored products: a day's ad spend, charged to the seller (debit). Marketplace income. */
  ADVERTISING = 'advertising',
}

/**
 * Append-only vendor money ledger. A vendor's balance is the sum of its entries;
 * rows are never updated or deleted. Uniques make every automatic posting idempotent.
 */
@Entity('vendor_ledger_entries')
// One automatic posting of each type per vendor order; item returns post one set per return request instead.
// Partial unique index, created by the ReturnsAndTaxes migration (TypeORM cannot declare it).
@Index('UQ_ledger_type_vendor_order', { synchronize: false })
@Unique('UQ_ledger_type_return_request', ['type', 'returnRequestId'])
@Unique(['type', 'payoutId'])
@Index(['vendorId', 'createdAt'])
@Index(['vendorId', 'availableAt'])
export class LedgerEntry {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  vendorId: string;

  @ManyToOne(() => Vendor, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'vendorId' })
  vendor: Relation<Vendor>;

  @Column({ type: 'enum', enum: LedgerEntryType })
  type: LedgerEntryType;

  /** Signed, minor units: positive = credit to the vendor, negative = debit. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  amount: number;

  @Column({ type: 'char', length: 3 })
  currency: string;

  /** When the amount can be paid out (sales are held for the return window). */
  @Column({ type: 'timestamptz' })
  availableAt: Date;

  @Column({ type: 'uuid', nullable: true })
  vendorOrderId: string | null;

  @Column({ type: 'uuid', nullable: true })
  payoutId: string | null;

  /** Set on postings caused by a customer item return (see ReturnRequest). */
  @Column({ type: 'uuid', nullable: true })
  returnRequestId: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  note: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdById: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

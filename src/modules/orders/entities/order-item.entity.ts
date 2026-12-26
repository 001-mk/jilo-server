import type { CommissionSnapshot } from '../../../common/commission.js';
import type { Customization } from '../../../common/customization.js';
import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation } from 'typeorm';
import { bigintMoney, numericNumber } from '../../../common/utils/money.js';
import { VendorOrder } from './vendor-order.entity.js';

/** Snapshot of what was bought, at the price charged. Never changes after checkout. */
@Entity('order_items')
export class OrderItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  vendorOrderId: string;

  @ManyToOne(() => VendorOrder, (vendorOrder) => vendorOrder.items, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'vendorOrderId' })
  vendorOrder: Relation<VendorOrder>;

  /** Plain ids, not foreign keys: the snapshot must survive even if the catalog row is later removed. */
  @Index()
  @Column({ type: 'uuid' })
  productId: string;

  @Column({ type: 'uuid' })
  variantId: string;

  @Column({ type: 'varchar', length: 64 })
  variantSku: string;

  @Column({ type: 'varchar', length: 200 })
  productName: string;

  @Column({ type: 'varchar', length: 120 })
  variantTitle: string;

  @Column({ type: 'varchar', length: 512, nullable: true })
  imageUrl: string | null;

  /** HSN/SAC code at the time of sale, printed on the tax invoice. */
  @Column({ type: 'varchar', length: 8, nullable: true })
  hsnCode: string | null;

  @Column({ type: 'bigint', transformer: bigintMoney })
  unitPrice: number;

  /** Units still in the order (after any cancelled before shipping). */
  @Column({ type: 'int' })
  quantity: number;

  /** Units cancelled before shipping; kept for the order history. */
  @Column({ type: 'int', default: 0 })
  cancelledQuantity: number;

  @Column({ type: 'numeric', precision: 5, scale: 2, transformer: numericNumber })
  taxRate: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  taxAmount: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  discountAmount: number;

  @Column({ type: 'bigint', transformer: bigintMoney })
  lineTotal: number;

  /** Seller's price per unit at the time of sale (markup mode: what they receive per unit). */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  vendorUnitPrice: number;

  /** Marketplace commission on this line. */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  commissionAmount: number;

  /** What the buyer asked to be made (details + reference files), as it was when ordered. */
  @Column({ type: 'jsonb', nullable: true })
  customization: Customization | null;

  /** The commission rule as it was when ordered: later rule changes never affect this order. */
  @Column({ type: 'jsonb', nullable: true })
  commission: CommissionSnapshot | null;
}

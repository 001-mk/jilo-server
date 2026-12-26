import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { bigintMoney } from '../../../common/utils/money.js';
import { Product } from './product.entity.js';

/**
 * One sellable unit (e.g. "500 g", "Red / XL"). Stock lives here; the CHECK makes
 * overselling impossible even if application code had a bug.
 */
@Entity('product_variants')
@Unique(['vendorId', 'sku'])
@Check(`"stock" >= 0`)
export class ProductVariant {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  productId: string;

  @ManyToOne(() => Product, (product) => product.variants, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'productId' })
  product: Relation<Product>;

  /** Copied from the product so SKUs can be unique per vendor. */
  @Column({ type: 'uuid' })
  vendorId: string;

  @Column({ type: 'varchar', length: 64 })
  sku: string;

  @Column({ type: 'varchar', length: 120 })
  title: string;

  @Column({ type: 'jsonb', default: () => "'{}'" })
  attributes: Record<string, string>;

  /** What customers pay (minor units). Computed from vendorPrice and the commission rule; never set directly. */
  @Column({ type: 'bigint', transformer: bigintMoney })
  price: number;

  /** What the seller entered (minor units): their selling price (commission mode) or what they want to receive (markup mode). */
  @Column({ type: 'bigint', transformer: bigintMoney })
  vendorPrice: number;

  @Column({ type: 'bigint', nullable: true, transformer: bigintMoney })
  compareAtPrice: number | null;

  @Column({ type: 'int', default: 0 })
  stock: number;

  @Column({ type: 'boolean', default: true })
  isActive: boolean;

  /** Shown when this variant is picked (one of the product's gallery images). Null: the product cover. */
  @Column({ type: 'varchar', length: 512, nullable: true })
  imageUrl: string | null;

  @Column({ type: 'int', default: 0 })
  position: number;

  /** Packed weight and box size, used for courier rates and labels. */
  @Column({ type: 'int', nullable: true })
  weightGrams: number | null;

  /** Food and other perishables: batch and best-before date. Past the date the variant is taken off sale. */
  /** GTIN / EAN / UPC (8, 12, 13 or 14 digits). Optional: homemade and loose products have none. */
  @Column({ type: 'varchar', length: 14, nullable: true })
  barcode: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  batchNumber: string | null;

  @Column({ type: 'date', nullable: true })
  expiresOn: string | null;

  @Column({ type: 'smallint', nullable: true })
  lengthCm: number | null;

  @Column({ type: 'smallint', nullable: true })
  breadthCm: number | null;

  @Column({ type: 'smallint', nullable: true })
  heightCm: number | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

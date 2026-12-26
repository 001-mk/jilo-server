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
import { ProductStatus } from '../../../common/enums.js';
import { bigintMoney, numericNumber } from '../../../common/utils/money.js';
import { Vendor } from '../../vendors/vendor.entity.js';
import { Category } from './category.entity.js';
import { ProductVariant } from './product-variant.entity.js';

export interface ProductImage {
  url: string;
  alt: string;
}

/** Weighted full-text document: name matters most, then brand, then the short description. */
export const PRODUCT_SEARCH_EXPRESSION = `setweight(to_tsvector('english', coalesce("name", '')), 'A') || setweight(to_tsvector('english', coalesce("brand", '')), 'B') || setweight(to_tsvector('english', coalesce("shortDescription", '')), 'C')`;

@Entity('products')
@Index(['status', 'categoryId', 'minPrice'])
@Index(['status', 'createdAt'])
@Index(['vendorId', 'status', 'updatedAt'])
// Created by hand in the ProductSearchIndexes migration (TypeORM cannot declare GIN or partial indexes).
@Index('IDX_products_search', { synchronize: false })
@Index('IDX_products_active_listing', { synchronize: false })
@Index('IDX_products_brand_lower', { synchronize: false })
export class Product {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  vendorId: string;

  @ManyToOne(() => Vendor, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'vendorId' })
  vendor: Relation<Vendor>;

  @Column({ type: 'varchar', length: 200 })
  name: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 100 })
  slug: string;

  /** Plain text. Rendered escaped by clients. */
  @Column({ type: 'text' })
  description: string;

  @Column({ type: 'varchar', length: 500, default: '' })
  shortDescription: string;

  /** Null only for drafts waiting for a requested category (see catalog requests). */
  @Column({ type: 'uuid', nullable: true })
  categoryId: string | null;

  @ManyToOne(() => Category, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'categoryId' })
  category: Relation<Category>;

  @Column({ type: 'text', array: true, default: () => "'{}'" })
  tags: string[];

  /** Display name, kept in step with the master brand (search and filters use it). */
  @Column({ type: 'varchar', length: 80, nullable: true })
  brand: string | null;

  /** Master brand (brands table); "Unbranded / Generic" when the seller has none. */
  @Column({ type: 'uuid', nullable: true })
  brandId: string | null;

  /** Product-level attributes defined for the category (e.g. warranty, material, shelf life). */
  @Column({ type: 'jsonb', default: () => "'{}'" })
  specs: Record<string, string>;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  images: ProductImage[];

  /** HSN code (4–8 digits) for the GST invoice. */
  @Column({ type: 'varchar', length: 8, nullable: true })
  hsnCode: string | null;

  /** standard = courier anywhere; local = only within the seller's local delivery pincodes (fresh food, ice). */
  @Column({ type: 'varchar', length: 10, default: 'standard' })
  deliveryType: 'standard' | 'local';

  /** Made to order: the buyer adds details and reference files (photos / PDF) when buying. */
  @Column({ type: 'boolean', default: false })
  isCustomizable: boolean;

  /** The buyer must fill in customization details before the item can be added to the cart. */
  @Column({ type: 'boolean', default: false })
  customizationRequired: boolean;

  /** Seller's instructions shown above the customization form (e.g. "Name to print, max 12 letters"). */
  @Column({ type: 'varchar', length: 500, nullable: true })
  customizationHint: string | null;

  /** GST rate in percent. */
  @Column({ type: 'numeric', precision: 5, scale: 2, default: 0, transformer: numericNumber })
  taxRate: number;

  @Column({ type: 'enum', enum: ProductStatus, default: ProductStatus.DRAFT })
  status: ProductStatus;

  /** Same item sold by other sellers (product_groups). Null: this listing stands alone. */
  @Column({ type: 'uuid', nullable: true })
  groupId: string | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  rejectionReason: string | null;

  @Column({ type: 'boolean', default: false })
  isFeatured: boolean;

  @Column({ type: 'boolean', default: false })
  isNewArrival: boolean;

  @Column({ type: 'boolean', default: false })
  isPopular: boolean;

  /** Admin-curated "Best deals" / offers placement on the storefront. */
  @Column({ type: 'boolean', default: false })
  isBestDeal: boolean;

  /** Seller-picked products from the same store, shown as "Goes well with" (max 12, order kept). */
  @Column({ type: 'uuid', array: true, default: () => "'{}'" })
  linkedProductIds: string[];

  /** Lowest active variant price (minor units), maintained by ProductsService for sorting and price filters. */
  @Column({ type: 'bigint', default: 0, transformer: bigintMoney })
  minPrice: number;

  @Column({ type: 'numeric', precision: 2, scale: 1, default: 0, transformer: numericNumber })
  ratingAvg: number;

  @Column({ type: 'int', default: 0 })
  ratingCount: number;

  @Column({ type: 'int', default: 0 })
  soldCount: number;

  @Column({
    type: 'tsvector',
    generatedType: 'STORED',
    asExpression: PRODUCT_SEARCH_EXPRESSION,
    select: false,
    insert: false,
    update: false,
    nullable: true,
  })
  searchVector: string;

  @OneToMany(() => ProductVariant, (variant) => variant.product, { cascade: ['insert'] })
  variants: Relation<ProductVariant[]>;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

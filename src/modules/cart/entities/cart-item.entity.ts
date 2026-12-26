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
  UpdateDateColumn,
} from 'typeorm';
import { ProductVariant } from '../../catalog/entities/product-variant.entity.js';
import type { Customization } from '../../../common/customization.js';
import { User } from '../../users/entities/user.entity.js';

/** Cart lines store only the variant + quantity. Prices are always re-read from the catalog at checkout. */
@Entity('cart_items')
@Unique(['userId', 'variantId'])
export class CartItem {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: Relation<User>;

  @Index()
  @Column({ type: 'uuid' })
  variantId: string;

  /** Deleting a variant removes it from every cart. */
  @ManyToOne(() => ProductVariant, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'variantId' })
  variant: Relation<ProductVariant>;

  @Column({ type: 'int' })
  quantity: number;

  /** Buyer's details and reference files for a customizable product (copied onto the order item). */
  @Column({ type: 'jsonb', nullable: true })
  customization: Customization | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

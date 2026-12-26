import { Column, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn, type Relation, Unique } from 'typeorm';
import { Product } from '../catalog/entities/product.entity.js';
import { User } from '../users/entities/user.entity.js';

/** Recently viewed products. Purged after 90 days by HistoryService. */
@Entity('browsing_history')
@Unique(['userId', 'productId'])
@Index(['userId', 'viewedAt'])
export class BrowsingHistory {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: Relation<User>;

  @Column({ type: 'uuid' })
  productId: string;

  @ManyToOne(() => Product, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'productId' })
  product: Relation<Product>;

  @Index()
  @Column({ type: 'timestamptz', default: () => 'now()' })
  viewedAt: Date;
}

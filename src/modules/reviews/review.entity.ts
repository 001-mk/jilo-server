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
import { ModerationStatus } from '../../common/enums.js';
import { Product } from '../catalog/entities/product.entity.js';
import { User } from '../users/entities/user.entity.js';

@Entity('reviews')
@Unique(['productId', 'userId'])
@Index(['productId', 'status', 'createdAt'])
@Check(`"rating" BETWEEN 1 AND 5`)
export class Review {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  productId: string;

  @ManyToOne(() => Product, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'productId' })
  product: Relation<Product>;

  @Index()
  @Column({ type: 'uuid' })
  vendorId: string;

  @Index()
  @Column({ type: 'uuid', select: false })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: Relation<User>;

  /** Display name only (first name + initial). Emails are never stored on reviews. */
  @Column({ type: 'varchar', length: 100 })
  userName: string;

  @Column({ type: 'smallint' })
  rating: number;

  @Column({ type: 'varchar', length: 120, default: '' })
  title: string;

  @Column({ type: 'varchar', length: 3000 })
  comment: string;

  @Column({ type: 'jsonb', default: () => "'[]'" })
  images: string[];

  @Column({ type: 'boolean', default: true })
  isVerifiedPurchase: boolean;

  @Column({ type: 'enum', enum: ModerationStatus, default: ModerationStatus.PUBLISHED })
  status: ModerationStatus;

  @Column({ type: 'varchar', length: 2000, nullable: true })
  vendorReply: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  vendorRepliedAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

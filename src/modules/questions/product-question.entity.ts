import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';

/** Shopper question about a product, answered by its seller. Shown publicly once answered. */
@Entity('product_questions')
@Index(['productId', 'status', 'createdAt'])
@Index(['vendorId', 'answeredAt'])
export class ProductQuestion {
  @PrimaryGeneratedColumn('uuid') id: string;
  @Column({ type: 'uuid' }) productId: string;
  @Column({ type: 'uuid' }) vendorId: string;
  @Column({ type: 'uuid' }) userId: string;
  /** First name only, for display. */
  @Column({ type: 'varchar', length: 80 }) userName: string;
  @Column({ type: 'varchar', length: 500 }) question: string;
  @Column({ type: 'varchar', length: 1000, nullable: true }) answer: string | null;
  @Column({ type: 'timestamptz', nullable: true }) answeredAt: Date | null;
  /** published | hidden (moderation). Unanswered questions are never public. */
  @Column({ type: 'varchar', length: 12, default: 'published' }) status: 'published' | 'hidden';
  @CreateDateColumn({ type: 'timestamptz' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamptz' }) updatedAt: Date;
}

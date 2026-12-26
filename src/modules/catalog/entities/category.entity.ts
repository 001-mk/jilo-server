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

@Entity('categories')
export class Category {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 80 })
  name: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 100 })
  slug: string;

  @Index()
  @Column({ type: 'uuid', nullable: true })
  parentId: string | null;

  @ManyToOne(() => Category, { onDelete: 'RESTRICT', nullable: true })
  @JoinColumn({ name: 'parentId' })
  parent: Relation<Category> | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  imageUrl: string | null;

  @Column({ type: 'int', default: 0 })
  position: number;

  @Column({ type: 'boolean', default: true })
  isActive: boolean;

  /** Days after delivery items in this category may be returned. null = same as the parent (or the platform default); 0 = not returnable. */
  @Column({ type: 'smallint', nullable: true })
  returnWindowDays: number | null;

  /** Window in hours ("same day", "24 hours"); overrides returnWindowDays. null = inherit. */
  @Column({ type: 'int', nullable: true })
  returnWindowHours: number | null;

  /** Reasons a customer may choose (e.g. only damaged/quality for vegetables). null = inherit / all. */
  @Column({ type: 'text', array: true, nullable: true })
  returnReasons: string[] | null;

  /** Whether customers may ask for a replacement instead of a refund. null = inherit (default yes). */
  @Column({ type: 'boolean', nullable: true })
  allowReplacement: boolean | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

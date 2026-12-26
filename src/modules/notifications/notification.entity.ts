import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

/** One in-app message for one user (staff broadcasts are fanned out to each staff member). */
@Entity('notifications')
@Index(['userId', 'createdAt'])
@Index(['userId', 'readAt'])
export class Notification {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  userId: string;

  /** Machine-readable kind, e.g. "return.requested", for icons and filtering. */
  @Column({ type: 'varchar', length: 60 })
  type: string;

  @Column({ type: 'varchar', length: 160 })
  title: string;

  @Column({ type: 'varchar', length: 500, default: '' })
  body: string;

  /** Where the bell should take the user: a path in the app that receives it (storefront or admin panel). */
  @Column({ type: 'varchar', length: 300, nullable: true })
  link: string | null;

  @Index()
  @Column({ type: 'timestamptz', nullable: true })
  readAt: Date | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

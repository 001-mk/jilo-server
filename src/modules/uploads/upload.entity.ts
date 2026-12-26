import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export enum UploadStatus {
  PENDING = 'pending',
  READY = 'ready',
  REJECTED = 'rejected',
}

/**
 * Every file that goes into R2. Presigned uploads land under `tmp/` first and are only
 * copied to their public key after the server has checked size and magic bytes.
 */
@Entity('uploads')
@Index(['status', 'createdAt'])
export class Upload {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  ownerId: string;

  @Column({ type: 'varchar', length: 20 })
  folder: string;

  /** Object key while pending (tmp/...). */
  @Column({ type: 'varchar', length: 255 })
  tmpKey: string;

  /** Public object key once ready. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 255 })
  key: string;

  @Column({ type: 'varchar', length: 40 })
  contentType: string;

  @Column({ type: 'int' })
  size: number;

  @Column({ type: 'enum', enum: UploadStatus, default: UploadStatus.PENDING })
  status: UploadStatus;

  @Column({ type: 'varchar', length: 512, nullable: true })
  url: string | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  rejectReason: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @Column({ type: 'timestamptz', nullable: true })
  confirmedAt: Date | null;
}

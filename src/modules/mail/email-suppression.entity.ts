import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';

export enum SuppressionReason {
  BOUNCED = 'bounced',
  COMPLAINED = 'complained',
  MANUAL = 'manual',
}

/**
 * Addresses we must not email again (hard bounce or spam complaint, reported by Resend).
 * Sending to them hurts the domain's sender reputation and deliverability for everyone.
 */
@Entity('email_suppressions')
export class EmailSuppression {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Stored lower-case. */
  @Index({ unique: true })
  @Column({ type: 'varchar', length: 254 })
  email: string;

  @Column({ type: 'enum', enum: SuppressionReason })
  reason: SuppressionReason;

  @Column({ type: 'varchar', length: 300, nullable: true })
  detail: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

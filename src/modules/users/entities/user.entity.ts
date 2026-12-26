import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, UpdateDateColumn } from 'typeorm';
import { Role, UserStatus } from '../../../common/enums.js';

@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 254 })
  email: string;

  /** Never selected unless explicitly requested with addSelect. */
  @Column({ type: 'varchar', length: 255, select: false })
  passwordHash: string;

  @Column({ type: 'varchar', length: 80 })
  firstName: string;

  @Column({ type: 'varchar', length: 80, nullable: true })
  lastName: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  phone: string | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  avatarUrl: string | null;

  @Index()
  @Column({ type: 'enum', enum: Role, default: Role.CUSTOMER })
  role: Role;

  /** Staff only: which staff role (permission bundle) applies. null = the built-in role for the account type. */
  @Column({ type: 'uuid', nullable: true })
  staffRoleId: string | null;

  @Column({ type: 'enum', enum: UserStatus, default: UserStatus.ACTIVE })
  status: UserStatus;

  @Column({ type: 'timestamptz', nullable: true })
  emailVerifiedAt: Date | null;

  @Column({ type: 'int', default: 0, select: false })
  failedLoginAttempts: number;

  @Column({ type: 'timestamptz', nullable: true, select: false })
  lockedUntil: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastLoginAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  passwordChangedAt: Date | null;

  /** TOTP secret, AES-256-GCM encrypted. Set during setup, active once mfaEnabledAt is set. */
  @Column({ type: 'text', nullable: true, select: false })
  mfaSecretEncrypted: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  mfaEnabledAt: Date | null;

  /** Last accepted TOTP time-step: a code can never be used twice. */
  @Column({ type: 'bigint', nullable: true, select: false })
  mfaLastCounter: string | null;

  /** SHA-256 hashes of unused one-time recovery codes. */
  @Column({ type: 'text', array: true, nullable: true, select: false })
  mfaRecoveryCodeHashes: string[] | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

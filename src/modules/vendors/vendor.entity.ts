import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  OneToOne,
  PrimaryGeneratedColumn,
  type Relation,
  UpdateDateColumn,
} from 'typeorm';
import { VendorStatus } from '../../common/enums.js';
import { numericNumber } from '../../common/utils/money.js';
import { User } from '../users/entities/user.entity.js';

export interface VendorAddress {
  line1: string;
  line2?: string | null;
  city: string;
  state: string;
  postalCode: string;
  country: string;
}

@Entity('vendors')
export class Vendor {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'uuid' })
  ownerId: string;

  @OneToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'ownerId' })
  owner: Relation<User>;

  @Column({ type: 'varchar', length: 120 })
  storeName: string;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 100 })
  slug: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  logoUrl: string | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  bannerUrl: string | null;

  @Column({ type: 'varchar', length: 254 })
  contactEmail: string;

  @Column({ type: 'varchar', length: 20 })
  contactPhone: string;

  @Column({ type: 'jsonb' })
  address: VendorAddress;

  /** GSTIN is printed on invoices, so it is not secret. */
  @Column({ type: 'varchar', length: 15, nullable: true })
  gstin: string | null;

  /** AES-256-GCM encrypted. Never returned by the API. */
  @Column({ type: 'text', nullable: true, select: false })
  panEncrypted: string | null;

  /** AES-256-GCM encrypted JSON of bank details. Never returned by the API. */
  @Column({ type: 'text', nullable: true, select: false })
  bankAccountEncrypted: string | null;

  @Column({ type: 'varchar', length: 4, nullable: true })
  bankAccountLast4: string | null;

  /** Holiday mode: until this time the store's products stay visible but cannot be bought. */
  @Column({ type: 'timestamptz', nullable: true })
  holidayUntil: Date | null;

  @Column({ type: 'varchar', length: 200, nullable: true })
  holidayMessage: string | null;

  /** not_submitted → pending (documents uploaded) → verified | rejected. Documents live in vendor_documents. */
  @Column({ type: 'varchar', length: 14, default: 'not_submitted' })
  kycStatus: 'not_submitted' | 'pending' | 'verified' | 'rejected';

  @Column({ type: 'varchar', length: 500, nullable: true })
  kycNote: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  kycReviewedAt: Date | null;

  /** Shown in the storefront's featured stores. */
  @Column({ type: 'boolean', default: false })
  isFeatured: boolean;

  @Column({ type: 'int', default: 0 })
  featuredPosition: number;

  /** The seller delivers themselves (or with a local partner) to these pincodes: needed for local-only products. */
  @Column({ type: 'boolean', default: false })
  localDeliveryEnabled: boolean;

  @Column({ type: 'text', array: true, default: () => "'{}'" })
  localPincodes: string[];

  /** Payouts are blocked for a cooling-off period after bank details change (account-takeover defence). */
  @Column({ type: 'timestamptz', nullable: true })
  bankAccountUpdatedAt: Date | null;

  /** RazorpayX contact / fund account for automatic payouts; reset when bank details change. */
  @Column({ type: 'varchar', length: 40, nullable: true, select: false })
  razorpayxContactId: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true, select: false })
  razorpayxFundAccountId: string | null;

  /** Pickup location name registered with the courier aggregator (Shiprocket). */
  @Column({ type: 'varchar', length: 40, nullable: true })
  courierPickupLocation: string | null;

  @Index()
  @Column({ type: 'enum', enum: VendorStatus, default: VendorStatus.PENDING })
  status: VendorStatus;

  @Column({ type: 'varchar', length: 500, nullable: true })
  statusReason: string | null;

  /** Platform commission percentage applied to this vendor's sales. */
  @Column({ type: 'numeric', precision: 5, scale: 2, transformer: numericNumber })
  commissionRate: number;

  @Column({ type: 'timestamptz', nullable: true })
  approvedAt: Date | null;

  @Column({ type: 'uuid', nullable: true })
  approvedById: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

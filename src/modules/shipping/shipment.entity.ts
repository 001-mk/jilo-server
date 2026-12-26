import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  OneToOne,
  PrimaryGeneratedColumn,
  type Relation,
  Unique,
  UpdateDateColumn,
} from 'typeorm';
import { VendorOrder } from '../orders/entities/vendor-order.entity.js';

export enum ShipmentStatus {
  CREATED = 'created',
  AWB_ASSIGNED = 'awb_assigned',
  PICKUP_SCHEDULED = 'pickup_scheduled',
  IN_TRANSIT = 'in_transit',
  OUT_FOR_DELIVERY = 'out_for_delivery',
  DELIVERED = 'delivered',
  /** Delivery attempt failed (NDR); the courier will retry or return. */
  UNDELIVERED = 'undelivered',
  RTO_INITIATED = 'rto_initiated',
  RTO_DELIVERED = 'rto_delivered',
  CANCELLED = 'cancelled',
  FAILED = 'failed',
}

/** One parcel for one vendor order, booked with a courier aggregator. */
@Entity('shipments')
export class Shipment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'uuid' })
  vendorOrderId: string;

  @OneToOne(() => VendorOrder, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'vendorOrderId' })
  vendorOrder: Relation<VendorOrder>;

  @Column({ type: 'varchar', length: 20 })
  provider: string;

  @Column({ type: 'varchar', length: 40, nullable: true })
  providerOrderId: string | null;

  @Column({ type: 'varchar', length: 40, nullable: true })
  providerShipmentId: string | null;

  @Index({ unique: true })
  @Column({ type: 'varchar', length: 40, nullable: true })
  awb: string | null;

  @Column({ type: 'varchar', length: 80, nullable: true })
  courierName: string | null;

  @Column({ type: 'enum', enum: ShipmentStatus, default: ShipmentStatus.CREATED })
  status: ShipmentStatus;

  /** Last status text exactly as the courier sent it. */
  @Column({ type: 'varchar', length: 80, nullable: true })
  rawStatus: string | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  labelUrl: string | null;

  @Column({ type: 'varchar', length: 512, nullable: true })
  trackingUrl: string | null;

  @Column({ type: 'int' })
  weightGrams: number;

  @Column({ type: 'smallint' })
  lengthCm: number;

  @Column({ type: 'smallint' })
  breadthCm: number;

  @Column({ type: 'smallint' })
  heightCm: number;

  @Column({ type: 'timestamptz', nullable: true })
  pickupScheduledAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  expectedDeliveryAt: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  lastEventAt: Date | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  error: string | null;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz' })
  updatedAt: Date;
}

/** Tracking scans. The unique key makes repeated webhooks harmless. */
@Entity('shipment_events')
@Unique(['shipmentId', 'rawStatus', 'occurredAt'])
@Index(['shipmentId', 'occurredAt'])
export class ShipmentEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  shipmentId: string;

  @ManyToOne(() => Shipment, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'shipmentId' })
  shipment: Relation<Shipment>;

  @Column({ type: 'varchar', length: 80 })
  rawStatus: string;

  @Column({ type: 'varchar', length: 300, nullable: true })
  description: string | null;

  @Column({ type: 'varchar', length: 120, nullable: true })
  location: string | null;

  @Column({ type: 'timestamptz' })
  occurredAt: Date;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

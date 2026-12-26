import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm';
import { VendorOrderStatus } from '../../../common/enums.js';

/** Timeline shown to customers and an audit trail of who changed what. */
@Entity('order_status_history')
export class OrderStatusHistory {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ type: 'uuid' })
  vendorOrderId: string;

  @Column({ type: 'enum', enum: VendorOrderStatus, nullable: true })
  fromStatus: VendorOrderStatus | null;

  @Column({ type: 'enum', enum: VendorOrderStatus })
  toStatus: VendorOrderStatus;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note: string | null;

  @Column({ type: 'uuid', nullable: true })
  changedById: string | null;

  @Column({ type: 'varchar', length: 20 })
  changedByRole: string;

  @CreateDateColumn({ type: 'timestamptz' })
  createdAt: Date;
}

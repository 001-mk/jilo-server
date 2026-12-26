import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, Unique } from 'typeorm';

/** Every webhook event id we accepted, so provider retries are processed exactly once. */
@Entity('webhook_events')
@Unique(['provider', 'eventId'])
export class WebhookEvent {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 20 })
  provider: string;

  @Column({ type: 'varchar', length: 120 })
  eventId: string;

  @Column({ type: 'varchar', length: 60 })
  eventType: string;

  @CreateDateColumn({ type: 'timestamptz' })
  receivedAt: Date;
}

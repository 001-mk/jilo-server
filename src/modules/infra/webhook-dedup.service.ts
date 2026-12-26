import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { WebhookEvent } from './webhook-event.entity.js';

/**
 * Exactly-once webhook handling. The event id is claimed with an insert; if the handler
 * throws, the claim is released so the provider's retry is processed again.
 */
@Injectable()
export class WebhookDedupService {
  constructor(@InjectRepository(WebhookEvent) private readonly events: Repository<WebhookEvent>) {}

  async once(
    provider: string,
    eventId: string | undefined,
    eventType: string,
    handler: () => Promise<void>,
  ): Promise<'processed' | 'duplicate'> {
    if (!eventId) {
      // No id supplied: handlers are idempotent by design, so just run it.
      await handler();
      return 'processed';
    }
    const result = await this.events
      .createQueryBuilder()
      .insert()
      .values({ provider, eventId: eventId.slice(0, 120), eventType: eventType.slice(0, 60) })
      .orIgnore()
      .execute();
    if (!result.identifiers.length || !result.identifiers[0]) return 'duplicate';

    try {
      await handler();
      return 'processed';
    } catch (err) {
      await this.events.delete({ provider, eventId: eventId.slice(0, 120) });
      throw err;
    }
  }
}

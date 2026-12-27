import { Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { GOODS_ONLY } from '../catalog/departments.js';
import { LOW_STOCK } from '../catalog/products.service.js';
import { MailService } from '../mail/mail.service.js';
import { NotificationsService } from '../notifications/notifications.module.js';

const ABANDONED_AFTER_HOURS = 24;
const ABANDONED_LOOKBACK_HOURS = 72;
const REMIND_AT_MOST_EVERY_DAYS = 7;

/**
 * Scheduled nudges: a daily low-stock digest for sellers, and one reminder email for carts left
 * behind (only if the shopper has not ordered since and was not reminded in the last week).
 */
@Injectable()
export class EngagementService {
  private readonly logger = new Logger(EngagementService.name);
  private readonly webAppUrl: string;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.webAppUrl = config.get('webAppUrl', { infer: true });
  }

  @Cron('0 30 3 * * *', { name: 'low-stock-digest', timeZone: 'Asia/Kolkata' }) // 09:00 IST
  async lowStockDigest(): Promise<void> {
    const rows = (await this.dataSource.query(
      `SELECT p."vendorId",
              COUNT(*) FILTER (WHERE pv.stock = 0)::int AS out,
              COUNT(*) FILTER (WHERE pv.stock > 0 AND pv.stock <= $1)::int AS low
         FROM product_variants pv JOIN products p ON p.id = pv."productId"
        WHERE p.status = 'active' AND pv."isActive" AND pv.stock <= $1 AND ${GOODS_ONLY}
        GROUP BY p."vendorId"`,
      [LOW_STOCK],
    )) as { vendorId: string; out: number; low: number }[];
    for (const r of rows) {
      const parts = [r.out ? `${r.out} sold out` : '', r.low ? `${r.low} running low (≤ ${LOW_STOCK})` : ''].filter(
        Boolean,
      );
      await this.notifications.toVendor(r.vendorId, {
        type: 'stock.low',
        title: 'Restock reminder',
        body: `${parts.join(', ')}. Shoppers can't buy sold-out options.`,
        link: '/product/all_product?stock=low',
      });
    }
    if (rows.length) this.logger.log(`Low-stock digest sent to ${rows.length} sellers`);
  }

  @Cron(CronExpression.EVERY_HOUR, { name: 'abandoned-carts' })
  async abandonedCarts(): Promise<void> {
    const users = (await this.dataSource.query(
      `SELECT u.id, u.email, u."firstName", COUNT(ci.id)::int AS items
         FROM cart_items ci JOIN users u ON u.id = ci."userId"
        WHERE u.status = 'active' AND u."emailVerifiedAt" IS NOT NULL
        GROUP BY u.id
       HAVING MAX(ci."updatedAt") < now() - make_interval(hours => $1)
          AND MAX(ci."updatedAt") > now() - make_interval(hours => $2)
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o."userId" = u.id AND o."createdAt" > MAX(ci."updatedAt"))
          AND NOT EXISTS (SELECT 1 FROM cart_reminders r WHERE r."userId" = u.id AND r."sentAt" > now() - make_interval(days => $3))
        LIMIT 200`,
      [ABANDONED_AFTER_HOURS, ABANDONED_LOOKBACK_HOURS, REMIND_AT_MOST_EVERY_DAYS],
    )) as { id: string; email: string; firstName: string; items: number }[];
    for (const u of users) {
      // Record first so a crash mid-loop never emails anyone twice.
      await this.dataSource.query(
        `INSERT INTO cart_reminders ("userId", "sentAt") VALUES ($1, now()) ON CONFLICT ("userId") DO UPDATE SET "sentAt" = now()`,
        [u.id],
      );
      this.mail.sendGeneric(
        u.email,
        'You left something in your cart',
        {
          title: `Still thinking it over, ${u.firstName || 'there'}?`,
          paragraphs: [
            `You have ${u.items} item${u.items === 1 ? '' : 's'} waiting in your cart. Stock is limited, so check out before they sell out.`,
          ],
          actionUrl: `${this.webAppUrl}/shopping-cart`,
          actionLabel: 'View my cart',
        },
        `cart-reminder-${u.id}-${new Date().toISOString().slice(0, 10)}`,
      );
    }
    if (users.length) this.logger.log(`Sent ${users.length} cart reminders`);
  }
}

@Module({ providers: [EngagementService] })
export class EngagementModule {}

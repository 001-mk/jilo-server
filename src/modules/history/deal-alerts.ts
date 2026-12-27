import { BadRequestException, Body, Controller, Get, Injectable, Logger, Post } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { IsBoolean } from 'class-validator';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { CurrentUser } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { GOODS_ONLY } from '../catalog/departments.js';
import { MailService } from '../mail/mail.service.js';

export interface ViewedDeal {
  userId: string;
  email: string;
  token: string;
  offer: string;
  name: string;
  slug: string;
  store: string;
  code: string | null;
  minimum: string | null;
  price: string;
  discounted: boolean;
}

// Claim one offer per shopper atomically across workers. A store coupon applies to
// the seller's goods, so viewing several of them still produces only one alert.
export const CLAIM_DEALS = `
WITH choices AS (
  SELECT a."userId", a.email, a.token, deal.*
  FROM viewed_deal_preferences a
  JOIN users u ON u.id = a."userId" AND u.email = a.email
  CROSS JOIN LATERAL (
    SELECT p.name, p.slug, v."storeName" AS store, sale.*
    FROM (
      SELECT "productId", "viewedAt" FROM browsing_history
      WHERE "userId" = a."userId" AND "viewedAt" > now() - interval '90 days'
      ORDER BY "viewedAt" DESC LIMIT 50
    ) h
    JOIN products p ON p.id = h."productId" AND p.status = 'active'
    JOIN vendors v ON v.id = p."vendorId" AND v.status = 'approved'
    CROSS JOIN LATERAL (
      SELECT min(price) AS price,
             min(price) FILTER (WHERE "compareAtPrice" > price OR EXISTS (
               SELECT 1 FROM flash_sale_items i JOIN flash_sales f ON f.id = i."saleId"
               WHERE i."variantId" = variant.id AND i.state = 'live' AND f."cancelledAt" IS NULL
                 AND f."startsAt" <= now() AND f."endsAt" > now()
                 AND (i."quantityLimit" IS NULL OR i."soldCount" < i."quantityLimit")
             )) AS discounted
      FROM product_variants variant WHERE "productId" = p.id AND "isActive" AND stock > 0
    ) pv
    CROSS JOIN LATERAL (
      SELECT 'item/' || p.id || '/' || COALESCE(pv.discounted, pv.price) AS offer,
             NULL::varchar AS code, NULL::bigint AS minimum,
             COALESCE(pv.discounted, pv.price) AS price, pv.discounted IS NOT NULL AS discounted
      WHERE p."isBestDeal" OR pv.discounted IS NOT NULL
      UNION ALL
      SELECT 'coupon/' || c.id, c.code, c."minOrderAmount", pv.price, false
      FROM coupons c
      WHERE c."vendorId" = v.id AND c."isActive" AND c."isPublic"
        AND (c."startsAt" IS NULL OR c."startsAt" <= now())
        AND (c."endsAt" IS NULL OR c."endsAt" > now())
        AND (c."usageLimit" IS NULL OR c."usedCount" < c."usageLimit")
        AND (c."perUserLimit" IS NULL OR c."perUserLimit" > (
          SELECT count(*) FROM coupon_redemptions r WHERE r."couponId" = c.id AND r."userId" = a."userId"
        ))
    ) sale
    WHERE ${GOODS_ONLY} AND pv.price IS NOT NULL AND (v."holidayUntil" IS NULL OR v."holidayUntil" < now())
      AND NOT EXISTS (SELECT 1 FROM viewed_deal_receipts r WHERE r."userId" = a."userId" AND r.offer = sale.offer)
    ORDER BY h."viewedAt" DESC, sale.code NULLS FIRST LIMIT 1
  ) deal
  WHERE u.status = 'active' AND u."emailVerifiedAt" IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM viewed_deal_receipts r WHERE r."userId" = a."userId"
      AND r."sentAt" > now() - interval '24 hours')
  ORDER BY a."enabledAt" LIMIT 50 FOR UPDATE OF a SKIP LOCKED
), claimed AS (
  INSERT INTO viewed_deal_receipts ("userId", offer)
  SELECT "userId", offer FROM choices ON CONFLICT DO NOTHING RETURNING "userId", offer
)
SELECT choices.* FROM choices JOIN claimed USING ("userId", offer)`;

const rupees = (value: string) =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' }).format(Number(value) / 100);

export function describeDeal(d: ViewedDeal) {
  if (d.code) {
    const minimum = d.minimum && Number(d.minimum) > 0 ? ` on eligible orders of ${rupees(d.minimum)} or more` : '';
    return `Use code ${d.code} at ${d.store}${minimum}. You recently viewed ${d.name} from this store.`;
  }
  return d.discounted
    ? `${d.store} has a discounted option for ${d.name} at ${rupees(d.price)}.`
    : `${d.name} from ${d.store} is a Best Deal, starting at ${rupees(d.price)}.`;
}

@Injectable()
export class DealAlerts {
  private readonly logger = new Logger(DealAlerts.name);

  constructor(
    private readonly db: DataSource,
    private readonly mail: MailService,
  ) {}

  async preference(user: AuthUser) {
    const rows: unknown[] = await this.db.query(
      'SELECT 1 FROM viewed_deal_preferences WHERE "userId" = $1 AND email = $2',
      [user.id, user.email],
    );
    return { enabled: rows.length > 0 };
  }

  async setPreference(user: AuthUser, enabled: boolean) {
    if (!enabled) {
      await this.db.query('DELETE FROM viewed_deal_preferences WHERE "userId" = $1', [user.id]);
    } else {
      const saved: unknown[] = await this.db.query(
        `INSERT INTO viewed_deal_preferences ("userId", email, token)
         SELECT id, email, $2 FROM users WHERE id = $1 AND "emailVerifiedAt" IS NOT NULL AND status = 'active'
         ON CONFLICT ("userId") DO UPDATE SET email = EXCLUDED.email, "enabledAt" = now(),
           token = CASE WHEN viewed_deal_preferences.email = EXCLUDED.email THEN viewed_deal_preferences.token ELSE EXCLUDED.token END
         RETURNING "userId"`,
        [user.id, randomBytes(24).toString('hex')],
      );
      if (!saved.length) throw new BadRequestException('Verify your email before enabling deal alerts.');
    }
    return { enabled };
  }

  @Cron('0 */5 * * * *', { name: 'viewed-deal-alerts', waitForCompletion: true })
  async notify() {
    if (!this.mail.enabled) return;
    const deals: ViewedDeal[] = await this.db.query(CLAIM_DEALS);
    for (const d of deals) {
      const active: unknown[] = await this.db.query(
        `SELECT 1 FROM viewed_deal_preferences a JOIN users u ON u.id = a."userId" AND u.email = a.email
         WHERE a.token = $1 AND u.status = 'active' AND u."emailVerifiedAt" IS NOT NULL`,
        [d.token],
      );
      if (!active.length) continue;
      const base = this.mail.appUrl();
      try {
        await this.mail.sendDeal(
          d.email,
          {
            title: 'An offer on something you viewed',
            paragraphs: [describeDeal(d)],
            actionUrl: `${base}/products/${encodeURIComponent(d.slug)}`,
            actionLabel: 'View offer',
            note: 'Prices and availability may change. Check the listing for current terms.',
            unsubscribeUrl: `${base}/newsletter/unsubscribe/?token=${d.token}`,
          },
          `viewed/${d.userId}/${d.offer}`,
        );
      } catch {
        this.logger.warn('Deal email failed after provider retries. Releasing the offer for a later attempt.');
        await this.db.query('DELETE FROM viewed_deal_receipts WHERE "userId" = $1 AND offer = $2', [d.userId, d.offer]);
      }
    }
  }
}

class DealPreferenceDto {
  @IsBoolean() enabled: boolean;
}

@Controller('history/deals')
export class DealAlertsController {
  constructor(private readonly alerts: DealAlerts) {}

  @Get('preferences')
  get(@CurrentUser() user: AuthUser) {
    return this.alerts.preference(user);
  }

  @Post('preferences')
  update(@CurrentUser() user: AuthUser, @Body() dto: DealPreferenceDto) {
    return this.alerts.setPreference(user, dto.enabled);
  }
}

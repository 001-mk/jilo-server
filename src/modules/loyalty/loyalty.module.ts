import { BadRequestException, Controller, Get, Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomBytes } from 'node:crypto';
import { DataSource, type EntityManager } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { CurrentUser } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { NotificationsService } from '../notifications/notifications.module.js';

/**
 * Loyalty points ledger (append-only, like the seller ledger). Balance = sum of a user's entries.
 * Every automatic posting has a unique (user, type, ref) so retries never double-count.
 *   earn          +  on a delivered package          ref vo:<id>
 *   earn_reversal −  returned items / package        ref return:<id> | vo:<id>
 *   redeem        −  used at checkout                ref order:<id>
 *   redeem_refund +  order cancelled before shipping ref order:<id>
 *   referral      +  friend's first delivery         ref referral:<refereeId>
 */
@Injectable()
export class LoyaltyService {
  private readonly logger = new Logger(LoyaltyService.name);
  readonly settings: {
    enabled: boolean;
    earnPercent: number;
    pointValue: number;
    maxRedeemPercent: number;
    referralPoints: number;
  };
  private readonly webAppUrl: string;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.settings = config.get('commerce', { infer: true }).loyalty;
    this.webAppUrl = config.get('webAppUrl', { infer: true });
  }

  private async post(
    manager: EntityManager,
    userId: string,
    type: string,
    points: number,
    ref: string,
    note: string,
  ): Promise<boolean> {
    if (!points) return false;
    const rows = (await manager.query(
      `INSERT INTO loyalty_entries ("userId", type, points, ref, note) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT ("userId", type, ref) DO NOTHING RETURNING id`,
      [userId, type, points, ref, note],
    )) as unknown[];
    return rows.length > 0;
  }

  async balance(userId: string, manager: EntityManager = this.dataSource.manager): Promise<number> {
    const [row] = (await manager.query(
      `SELECT COALESCE(SUM(points), 0)::int AS balance FROM loyalty_entries WHERE "userId" = $1`,
      [userId],
    )) as {
      balance: number;
    }[];
    return row?.balance ?? 0;
  }

  /** Most points usable on an order worth `payable` (minor units, after coupons). */
  maxRedeemable(balance: number, payable: number): number {
    if (!this.settings.enabled || payable <= 0) return 0;
    const cap = Math.floor((payable * this.settings.maxRedeemPercent) / 100 / this.settings.pointValue);
    return Math.max(0, Math.min(balance, cap));
  }

  toMoney(points: number) {
    return points * this.settings.pointValue;
  }

  /** Inside the checkout transaction: locks the user's points so two checkouts can't spend them twice. */
  async redeem(manager: EntityManager, userId: string, orderId: string, points: number): Promise<void> {
    if (points <= 0) return;
    await manager.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
    if ((await this.balance(userId, manager)) < points) throw new BadRequestException('Not enough points');
    await this.post(manager, userId, 'redeem', -points, `order:${orderId}`, 'Used at checkout');
  }

  /** Whole order cancelled or never paid: give the points back. */
  async refundRedemption(manager: EntityManager, orderId: string): Promise<void> {
    const [used] = (await manager.query(
      `SELECT "userId", points FROM loyalty_entries WHERE type = 'redeem' AND ref = $1`,
      [`order:${orderId}`],
    )) as {
      userId: string;
      points: number;
    }[];
    if (used)
      await this.post(
        manager,
        used.userId,
        'redeem_refund',
        -used.points,
        `order:${orderId}`,
        'Order cancelled: points returned',
      );
  }

  /** Package delivered: earn points, and reward a referral on the shopper's first delivery. Never throws. */
  async onDelivered(vo: { id: string; orderId: string; total: number; vendorOrderNumber: string }): Promise<void> {
    if (!this.settings.enabled) return;
    try {
      const [order] = (await this.dataSource.query(`SELECT "userId" FROM orders WHERE id = $1`, [vo.orderId])) as {
        userId: string;
      }[];
      if (!order) return;
      const points = Math.floor((vo.total * this.settings.earnPercent) / 100 / this.settings.pointValue);
      if (
        await this.post(
          this.dataSource.manager,
          order.userId,
          'earn',
          points,
          `vo:${vo.id}`,
          `Order ${vo.vendorOrderNumber} delivered`,
        )
      ) {
        void this.notifications.toUser(order.userId, {
          type: 'loyalty.earned',
          title: `You earned ${points} points`,
          body: `For order ${vo.vendorOrderNumber}.`,
          link: '/my-profile/my-points',
        });
      }
      await this.rewardReferral(order.userId);
    } catch (err) {
      this.logger.warn(`Loyalty on delivery failed: ${(err as Error).message}`);
    }
  }

  private async rewardReferral(refereeId: string) {
    const reward = this.settings.referralPoints;
    if (!reward) return;
    const [ref] = (await this.dataSource.query(
      `UPDATE referrals SET "rewardedAt" = now() WHERE "refereeId" = $1 AND "rewardedAt" IS NULL RETURNING "referrerId"`,
      [refereeId],
    )) as [{ referrerId: string }[], number];
    const referrerId = ref?.[0]?.referrerId;
    if (!referrerId) return;
    const m = this.dataSource.manager;
    await this.post(
      m,
      referrerId,
      'referral',
      reward,
      `referral:${refereeId}`,
      'A friend you invited received their first order',
    );
    await this.post(
      m,
      refereeId,
      'referral',
      reward,
      `referral:${refereeId}`,
      'Welcome bonus for joining through a friend',
    );
    void this.notifications.toUser(referrerId, {
      type: 'loyalty.referral',
      title: `You earned ${reward} referral points`,
      body: 'Your friend received their first order.',
      link: '/my-profile/my-points',
    });
  }

  /** Items came back: take back the points earned on them (never more than were earned). */
  async reverseForReturn(vendorOrderId: string, refundAmount: number, returnRequestId: string): Promise<void> {
    try {
      const [earned] = (await this.dataSource.query(
        `SELECT "userId", points FROM loyalty_entries WHERE type = 'earn' AND ref = $1`,
        [`vo:${vendorOrderId}`],
      )) as {
        userId: string;
        points: number;
      }[];
      if (!earned) return;
      const points = Math.min(
        earned.points,
        Math.floor((refundAmount * this.settings.earnPercent) / 100 / this.settings.pointValue),
      );
      await this.post(
        this.dataSource.manager,
        earned.userId,
        'earn_reversal',
        -points,
        `return:${returnRequestId}`,
        'Items returned',
      );
    } catch (err) {
      this.logger.warn(`Loyalty reversal failed: ${(err as Error).message}`);
    }
  }

  // ---------------- referrals ----------------

  async referralCode(userId: string): Promise<string> {
    const [row] = (await this.dataSource.query(`SELECT code FROM referral_codes WHERE "userId" = $1`, [userId])) as {
      code: string;
    }[];
    if (row) return row.code;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = randomBytes(5)
        .toString('base64url')
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 7)
        .toUpperCase();
      const inserted = (await this.dataSource.query(
        `INSERT INTO referral_codes ("userId", code) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING code`,
        [userId, code],
      )) as { code: string }[];
      if (inserted[0]) return inserted[0].code;
      const [mine] = (await this.dataSource.query(`SELECT code FROM referral_codes WHERE "userId" = $1`, [userId])) as {
        code: string;
      }[];
      if (mine) return mine.code;
    }
    throw new Error('Could not create a referral code');
  }

  /** Called right after sign-up. Unknown codes and self-referrals are ignored silently. */
  async recordReferral(refereeId: string, code: string | undefined): Promise<void> {
    if (!code) return;
    const [owner] = (await this.dataSource
      .query(`SELECT "userId" FROM referral_codes WHERE code = $1`, [code.trim().toUpperCase()])
      .catch(() => [])) as { userId: string }[];
    if (!owner || owner.userId === refereeId) return;
    await this.dataSource
      .query(`INSERT INTO referrals ("refereeId", "referrerId") VALUES ($1, $2) ON CONFLICT DO NOTHING`, [
        refereeId,
        owner.userId,
      ])
      .catch((err: Error) => this.logger.warn(`Referral not saved: ${err.message}`));
  }

  async summary(userId: string) {
    const [entries, [stats], code] = await Promise.all([
      this.dataSource.query(
        `SELECT id, type, points, note, "createdAt" FROM loyalty_entries WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 50`,
        [userId],
      ),
      this.dataSource.query(
        `SELECT COUNT(*)::int AS invited, COUNT("rewardedAt")::int AS rewarded FROM referrals WHERE "referrerId" = $1`,
        [userId],
      ) as Promise<{ invited: number; rewarded: number }[]>,
      this.referralCode(userId),
    ]);
    return {
      enabled: this.settings.enabled,
      balance: await this.balance(userId),
      pointValue: this.settings.pointValue,
      earnPercent: this.settings.earnPercent,
      maxRedeemPercent: this.settings.maxRedeemPercent,
      referral: {
        code,
        link: `${this.webAppUrl}/signup?ref=${code}`,
        rewardPoints: this.settings.referralPoints,
        ...(stats ?? { invited: 0, rewarded: 0 }),
      },
      entries: entries as { id: string; type: string; points: number; note: string; createdAt: string }[],
    };
  }
}

@ApiTags('loyalty')
@Controller('loyalty')
export class LoyaltyController {
  constructor(private readonly loyalty: LoyaltyService) {}

  @Get()
  summary(@CurrentUser() user: AuthUser) {
    return this.loyalty.summary(user.id);
  }
}

@Global()
@Module({
  controllers: [LoyaltyController],
  providers: [LoyaltyService],
  exports: [LoyaltyService],
})
export class LoyaltyModule {}

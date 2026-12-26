import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { sendNotification, WebPushError } from 'web-push';
import type { AppConfig } from '../../config/configuration.js';
import type { NotificationInput } from './notifications.module.js';

export type PushSubscriptionInput = { endpoint: string; keys: { p256dh: string; auth: string } };

/** Only HTTPS endpoints of the browsers' own push services are accepted (no arbitrary URLs: SSRF). */
const PUSH_HOSTS = [
  /(^|\.)fcm\.googleapis\.com$/,
  /(^|\.)android\.googleapis\.com$/,
  /(^|\.)updates\.push\.services\.mozilla\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/,
  /(^|\.)push\.apple\.com$/,
];
export function isPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((h) => h.test(u.hostname));
  } catch {
    return false;
  }
}

/** The notification as the service worker shows it. Links stay on our own site. */
export function pushPayload(input: NotificationInput): string {
  const link = input.link && input.link.startsWith('/') && !input.link.startsWith('//') ? input.link : '/';
  return JSON.stringify({ title: input.title.slice(0, 120), body: (input.body ?? '').slice(0, 240), link, tag: input.type.slice(0, 60) });
}

/**
 * Browser push (Web Push with VAPID keys). Off when the keys are not configured. Sending never throws
 * and never delays the caller; subscriptions the browser revoked (404/410) or that keep failing are removed.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly vapid: { subject: string; publicKey: string; privateKey: string } | null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    config: ConfigService<AppConfig, true>,
  ) {
    const p = config.get('push', { infer: true });
    this.vapid = p.publicKey && p.privateKey ? { subject: p.subject, publicKey: p.publicKey, privateKey: p.privateKey } : null;
  }

  get publicKey(): string | null {
    return this.vapid?.publicKey ?? null;
  }

  async subscribe(userId: string, sub: PushSubscriptionInput, userAgent?: string) {
    if (!this.vapid) return { enabled: false };
    // Re-subscribing moves the browser to the user now signed in on it.
    await this.dataSource.query(
      `INSERT INTO push_subscriptions ("userId", endpoint, p256dh, auth, "userAgent") VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (endpoint) DO UPDATE SET "userId" = EXCLUDED."userId", p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth,
         "userAgent" = EXCLUDED."userAgent", failures = 0`,
      [userId, sub.endpoint, sub.keys.p256dh, sub.keys.auth, userAgent?.slice(0, 300) ?? null],
    );
    const [{ count }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS count FROM push_subscriptions WHERE "userId" = $1`, [userId])) as { count: number }[];
    if (count > 10) {
      // At most 10 browsers per account: drop the oldest.
      await this.dataSource.query(
        `DELETE FROM push_subscriptions WHERE id IN (SELECT id FROM push_subscriptions WHERE "userId" = $1 ORDER BY "createdAt" ASC LIMIT $2)`,
        [userId, count - 10],
      );
    }
    return { enabled: true };
  }

  async unsubscribe(userId: string, endpoint: string) {
    await this.dataSource.query(`DELETE FROM push_subscriptions WHERE "userId" = $1 AND endpoint = $2`, [userId, endpoint]);
    return { ok: true };
  }

  async devices(userId: string) {
    return (await this.dataSource.query(`SELECT COUNT(*)::int AS count FROM push_subscriptions WHERE "userId" = $1`, [userId])) as { count: number }[];
  }

  /** Fire and forget: called after an in-app notification is saved. */
  send(userIds: string[], input: NotificationInput): void {
    if (!this.vapid || !userIds.length) return;
    void this.deliver(userIds, input).catch((err: Error) => this.logger.warn(`Push failed: ${err.message}`));
  }

  private async deliver(userIds: string[], input: NotificationInput): Promise<void> {
    const subs = (await this.dataSource.query(
      `SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE "userId" = ANY($1::uuid[]) LIMIT 500`,
      [userIds],
    )) as { id: string; endpoint: string; p256dh: string; auth: string }[];
    const payload = pushPayload(input);
    await Promise.all(
      subs.map(async (s) => {
        try {
          await sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, {
            vapidDetails: this.vapid!,
            TTL: 24 * 3600,
            timeout: 10_000,
            urgency: 'normal',
          });
          await this.dataSource.query(`UPDATE push_subscriptions SET failures = 0, "lastSentAt" = now() WHERE id = $1`, [s.id]);
        } catch (err) {
          const gone = err instanceof WebPushError && (err.statusCode === 404 || err.statusCode === 410);
          await this.dataSource.query(
            gone ? `DELETE FROM push_subscriptions WHERE id = $1` : `DELETE FROM push_subscriptions WHERE id = $1 AND failures >= 4`,
            [s.id],
          );
          if (!gone) await this.dataSource.query(`UPDATE push_subscriptions SET failures = failures + 1 WHERE id = $1`, [s.id]);
        }
      }),
    );
  }
}

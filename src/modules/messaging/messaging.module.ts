import { recordIntegrationFailure } from '../trust/integration-monitor.js';
import { Global, Injectable, Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';

/**
 * Short transactional texts (order placed, shipped, delivered…) by SMS or WhatsApp via Twilio.
 * Fire-and-forget: a failed message is logged and never affects the order.
 */
@Injectable()
export class MessagingService {
  private readonly logger = new Logger(MessagingService.name);
  private readonly settings: AppConfig['messaging'];
  private readonly webAppUrl: string;
  private readonly appName: string;

  constructor(config: ConfigService<AppConfig, true>) {
    this.settings = config.get('messaging', { infer: true });
    this.webAppUrl = config.get('webAppUrl', { infer: true });
    this.appName = config.get('appName', { infer: true });
  }

  get enabled() {
    const s = this.settings;
    return s.channel !== 'off' && Boolean(s.twilioSid && s.twilioToken && s.from);
  }

  /** E.164 for India by default: 10-digit numbers get +91. Returns null when the number looks invalid. */
  static normalize(phone: string | null | undefined): string | null {
    const digits = (phone ?? '').replace(/[^\d+]/g, '');
    if (/^\+\d{10,15}$/.test(digits)) return digits;
    const bare = digits.replace(/^\+/, '');
    if (/^[6-9]\d{9}$/.test(bare)) return `+91${bare}`;
    if (/^91[6-9]\d{9}$/.test(bare)) return `+${bare}`;
    if (/^0[6-9]\d{9}$/.test(bare)) return `+91${bare.slice(1)}`;
    return null;
  }

  orderUpdate(phone: string | null | undefined, text: string, orderId?: string): void {
    if (!this.enabled) return;
    const to = MessagingService.normalize(phone);
    if (!to) return;
    const link = orderId ? ` ${this.webAppUrl}/my-profile/my-order/order-details?id=${orderId}` : '';
    void this.send(to, `${this.appName}: ${text}${link}`).catch((err: Error) => {
      this.logger.warn(`Message to ${to.slice(0, 5)}… failed: ${err.message}`);
      recordIntegrationFailure('sms', 'send', err);
    });
  }

  private async send(to: string, body: string): Promise<void> {
    const s = this.settings;
    const prefix = s.channel === 'whatsapp' ? 'whatsapp:' : '';
    const res = await fetch(
      `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(s.twilioSid)}/Messages.json`,
      {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(`${s.twilioSid}:${s.twilioToken}`).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ To: `${prefix}${to}`, From: `${prefix}${s.from}`, Body: body.slice(0, 600) }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!res.ok) throw new Error(`Twilio ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

@Global()
@Module({ providers: [MessagingService], exports: [MessagingService] })
export class MessagingModule {}

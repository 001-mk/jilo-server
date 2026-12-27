import { recordIntegrationFailure } from '../trust/integration-monitor.js';
import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import ejs from 'ejs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { In, Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { VendorOrderStatus } from '../../common/enums.js';
import { EmailSuppression } from './email-suppression.entity.js';

type TemplateName = 'generic';
export type Audience = 'customer' | 'seller' | 'staff';

/** Customer-facing wording for each order status email. */
const STATUS_COPY: Partial<Record<VendorOrderStatus, { subject: string; title: string; text: string }>> = {
  [VendorOrderStatus.CONFIRMED]: {
    subject: 'Your order is confirmed',
    title: 'Order confirmed',
    text: 'The seller has confirmed your order and is getting it ready.',
  },
  [VendorOrderStatus.PROCESSING]: {
    subject: 'Your order is being packed',
    title: 'Being packed',
    text: 'Your items are being packed. We will tell you as soon as they are on the way.',
  },
  [VendorOrderStatus.SHIPPED]: {
    subject: 'Your order is on its way',
    title: 'Shipped',
    text: 'Your package has left the seller. You can follow it from your order page.',
  },
  [VendorOrderStatus.OUT_FOR_DELIVERY]: {
    subject: 'Your order arrives today',
    title: 'Out for delivery',
    text: 'Your package is out for delivery today. Please keep your phone nearby.',
  },
  [VendorOrderStatus.DELIVERED]: {
    subject: 'Your order was delivered',
    title: 'Delivered',
    text: 'Your package was delivered. We hope you love it! You can rate the products from your order page.',
  },
  [VendorOrderStatus.CANCELLED]: {
    subject: 'Your order was cancelled',
    title: 'Order cancelled',
    text: 'This part of your order was cancelled. If you paid online, the money is refunded to your original payment method (usually within 5–7 working days).',
  },
};

export interface GenericMail {
  title: string;
  paragraphs: string[];
  actionUrl?: string;
  actionLabel?: string;
  /** Inbox preview line. Defaults to the first paragraph. */
  preheader?: string;
  greeting?: string;
  /** Key facts shown as a small table (order number, amount…). */
  details?: { label: string; value: string }[];
  /** Small print under the button (security notes, expiry). */
  note?: string;
  unsubscribeUrl?: string;
  /** Decides the footer and "home" link: shop for customers, Seller Hub / admin panel for the rest. */
  audience?: Audience;
}

interface OutgoingMail {
  to: string[];
  subject: string;
  template: TemplateName;
  data: Record<string, unknown>;
  text?: string;
  /** Same key within 24 h = Resend sends it only once (safe retries, no duplicate order emails). */
  idempotencyKey?: string;
}

const MAX_ATTEMPTS = 4;
/** Resend accepts at most 50 recipients per email. */
const MAX_RECIPIENTS = 50;

/**
 * Transactional email through Resend's HTTP API.
 * - Fire-and-forget: a mail outage is logged but never fails the API request that triggered it.
 * - Sent one at a time with retries on 429/5xx (Resend's per-second rate limit).
 * - Addresses that hard-bounced or complained are skipped (see ResendWebhookController).
 * - All template variables are HTML-escaped (<%= %>).
 */
@Injectable()
export class MailService implements OnApplicationShutdown {
  private readonly logger = new Logger(MailService.name);
  private readonly settings: AppConfig['mail'];
  private readonly from: string;
  private readonly appName: string;
  private readonly shopUrl: string;
  private readonly adminUrl: string;
  private readonly templates = new Map<TemplateName, ejs.TemplateFunction>();
  private readonly templateDir = join(process.cwd(), 'templates', 'mail');
  private queue: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(EmailSuppression) private readonly suppressions: Repository<EmailSuppression>,
    config: ConfigService<AppConfig, true>,
  ) {
    this.settings = config.get('mail', { infer: true });
    this.appName = config.get('appName', { infer: true });
    this.shopUrl = config.get('webAppUrl', { infer: true });
    this.adminUrl = config.get('adminAppUrl', { infer: true });
    this.from = `${this.settings.fromName.replace(/[<>"]/g, '')} <${this.settings.fromAddress}>`;
    if (!this.enabled) this.logger.warn('RESEND_API_KEY / MAIL_FROM_ADDRESS not set: emails will be logged, not sent');
  }

  get enabled(): boolean {
    return Boolean(this.settings.resendApiKey && this.settings.fromAddress);
  }

  /** Staff inboxes for operational alerts (ADMIN_ALERT_EMAILS). */
  get adminRecipients(): string[] {
    return this.settings.adminAlertEmails;
  }

  /** Base URL of the app an audience uses (shop for customers, Seller Hub / admin panel otherwise). */
  appUrl(audience: Audience = 'customer'): string {
    return audience === 'customer' ? this.shopUrl : this.adminUrl;
  }

  sendPasswordReset(to: string, url: string, audience: Audience = 'customer', minutes = 30): void {
    const where =
      audience === 'customer'
        ? `your ${this.appName} account`
        : audience === 'seller'
          ? 'your Seller Hub account'
          : `your ${this.appName} admin account`;
    this.sendGeneric(to, 'Reset your password', {
      audience,
      title: 'Reset your password',
      preheader: `This link works for ${minutes} minutes.`,
      paragraphs: [
        `We received a request to reset the password for ${where}. Choose a new password with the button below.`,
      ],
      actionUrl: url,
      actionLabel: 'Choose a new password',
      note: `The link works for ${minutes} minutes and only once. If you did not ask for this, ignore this email: your password stays the same. Never share this link.`,
    });
  }

  sendEmailVerification(to: string, url: string, audience: Audience = 'customer'): void {
    this.sendGeneric(to, 'Confirm your email address', {
      audience,
      title: 'Confirm your email',
      preheader: 'One click to finish setting up your account.',
      paragraphs: [
        audience === 'seller'
          ? `Thanks for applying to sell on ${this.appName}! Please confirm your email address, then come back to the Seller Hub to finish your store application.`
          : `Welcome to ${this.appName}! Please confirm your email address to finish setting up your account and place orders.`,
      ],
      actionUrl: url,
      actionLabel: 'Confirm my email',
      note: 'The link works for 24 hours. If you did not create an account, you can ignore this email.',
    });
  }

  sendOrderPlaced(to: string, orderNumber: string, orderId?: string, total?: string): void {
    this.sendGeneric(
      to,
      `Order ${orderNumber} placed. Thank you!`,
      {
        title: 'Thank you for your order',
        preheader: `Order ${orderNumber} is with the sellers.`,
        paragraphs: [
          'We have received your order and passed it to the sellers. You will get an email at every step: confirmed, shipped and delivered.',
          'If your order has items from more than one seller, they may arrive in separate packages.',
        ],
        details: [{ label: 'Order number', value: orderNumber }, ...(total ? [{ label: 'Total', value: total }] : [])],
        ...(orderId
          ? {
              actionUrl: `${this.shopUrl}/my-profile/my-order/order-details?id=${orderId}`,
              actionLabel: 'View my order',
            }
          : {}),
      },
      `order-placed/${orderNumber}`,
    );
    if (this.adminRecipients.length) {
      this.sendGeneric(
        this.adminRecipients,
        `New order ${orderNumber}`,
        {
          audience: 'staff',
          title: 'New order received',
          paragraphs: [`Order ${orderNumber} was just placed.`],
          details: [
            { label: 'Order number', value: orderNumber },
            ...(total ? [{ label: 'Total', value: total }] : []),
          ],
          ...(orderId ? { actionUrl: `${this.adminUrl}/orders?id=${orderId}`, actionLabel: 'Open in admin' } : {}),
        },
        `order-alert/${orderNumber}`,
      );
    }
  }

  sendOrderStatus(to: string, orderNumber: string, status: VendorOrderStatus, orderId?: string): void {
    const copy = STATUS_COPY[status];
    if (!copy) return;
    this.sendGeneric(
      to,
      `${copy.subject} (${orderNumber})`,
      {
        title: copy.title,
        paragraphs: [copy.text],
        details: [{ label: 'Order', value: orderNumber }],
        ...(orderId
          ? {
              actionUrl: `${this.shopUrl}/my-profile/my-order/order-details?id=${orderId}`,
              actionLabel: status === VendorOrderStatus.DELIVERED ? 'Rate your products' : 'Track my order',
            }
          : {}),
      },
      `order-status/${orderNumber}/${status}`,
    );
  }

  sendVendorNewOrder(to: string, vendorOrderNumber: string, vendorOrderId?: string): void {
    this.sendGeneric(
      to,
      `New order ${vendorOrderNumber}`,
      {
        audience: 'seller',
        title: 'You have a new order',
        preheader: 'Confirm it soon to keep your dispatch time low.',
        paragraphs: [
          `Order ${vendorOrderNumber} is waiting for you. Please confirm and pack it: orders not shipped within 48 hours count as late.`,
        ],
        details: [{ label: 'Order', value: vendorOrderNumber }],
        actionUrl: `${this.adminUrl}/orders${vendorOrderId ? `?id=${vendorOrderId}` : ''}`,
        actionLabel: 'Open in Seller Hub',
      },
      `vendor-new-order/${vendorOrderNumber}`,
    );
  }

  sendVendorStatus(to: string, storeName: string, status: string, reason?: string | null): void {
    const copy: Record<string, { title: string; text: string }> = {
      approved: {
        title: 'Your store is approved 🎉',
        text: `Congratulations! "${storeName}" is now live on ${this.appName}. Add your products, design your shop page and start selling.`,
      },
      rejected: {
        title: 'Your store application was not approved',
        text: `We could not approve "${storeName}" yet. Please check the reason below, update your details and apply again.`,
      },
      suspended: {
        title: 'Your store has been suspended',
        text: `"${storeName}" is temporarily not visible to customers. Existing orders can still be completed. Contact support if you have questions.`,
      },
    };
    const c = copy[status] ?? {
      title: `${storeName}: ${status}`,
      text: `The status of your store "${storeName}" is now: ${status}.`,
    };
    this.sendGeneric(to, `${storeName}: ${c.title}`, {
      audience: 'seller',
      title: c.title,
      paragraphs: [c.text, ...(reason ? [`Reason: ${reason}`] : [])],
      actionUrl: `${this.adminUrl}/${status === 'approved' ? 'store/shop' : 'dashboard'}`,
      actionLabel: status === 'approved' ? 'Open Seller Hub' : 'Go to Seller Hub',
    });
  }

  sendGeneric(to: string | string[], subject: string, mail: GenericMail, idempotencyKey?: string): void {
    this.dispatch(this.prepareGeneric(to, subject, mail, idempotencyKey));
  }

  /** The deal worker must know whether the provider accepted the request. */
  sendDeal(to: string, mail: GenericMail, key: string): Promise<void> {
    const run = this.queue.then(() => this.send(this.prepareGeneric(to, mail.title, mail, key)));
    this.queue = run.catch((err: Error) => recordIntegrationFailure('email', 'deal', err));
    return run;
  }

  private prepareGeneric(
    to: string | string[],
    subject: string,
    mail: GenericMail,
    idempotencyKey?: string,
  ): OutgoingMail {
    const audience = mail.audience ?? 'customer';
    const data = {
      appName: this.appName,
      title: mail.title,
      preheader: mail.preheader ?? mail.paragraphs[0] ?? '',
      greeting: mail.greeting ?? 'Hello,',
      paragraphs: mail.paragraphs,
      actionUrl: mail.actionUrl ?? '',
      actionLabel: mail.actionLabel ?? 'Open',
      details: mail.details ?? [],
      note: mail.note ?? '',
      homeUrl: this.appUrl(audience),
      homeLabel:
        audience === 'customer' ? `Visit ${this.appName}` : audience === 'seller' ? 'Seller Hub' : 'Admin panel',
      supportEmail: this.settings.replyTo || this.settings.fromAddress,
      unsubscribeUrl: mail.unsubscribeUrl ?? '',
      reason: mail.unsubscribeUrl
        ? 'You opted in to email offers for recently viewed products.'
        : audience === 'customer'
          ? `You are receiving this email because you have an account on ${this.appName}.`
          : audience === 'seller'
            ? `You are receiving this email because you sell on ${this.appName}.`
            : `Staff notification from ${this.appName}.`,
      year: new Date().getFullYear(),
    };
    return {
      to: Array.isArray(to) ? to : [to],
      subject,
      template: 'generic',
      data,
      text: plainText(data),
      idempotencyKey,
    };
  }

  /** Waits (briefly) for queued emails so a deploy does not drop them. */
  async onApplicationShutdown(): Promise<void> {
    await Promise.race([this.queue, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  }

  // ---------------------------------------------------------------------------

  private dispatch(mail: OutgoingMail): void {
    const run = this.queue.then(() => this.send(mail));
    this.queue = run.catch((err: Error) => {
      this.logger.error(`Failed to send "${mail.template}" email: ${err.message}`);
      recordIntegrationFailure('email', mail.template, err);
    });
  }

  private async send(mail: OutgoingMail): Promise<void> {
    const recipients = await this.deliverable(mail.to);
    if (!recipients.length) return;
    const html = this.render(mail.template, mail.data);

    if (!this.enabled) {
      this.logger.log(`[mail disabled] to=${recipients.join(',')} subject="${mail.subject}"`);
      return;
    }

    for (let i = 0; i < recipients.length; i += MAX_RECIPIENTS) {
      const batch = recipients.slice(i, i + MAX_RECIPIENTS);
      const key = mail.idempotencyKey ? `${mail.idempotencyKey}#${i}`.slice(0, 256) : undefined;
      await this.post(
        {
          from: this.from,
          to: batch,
          subject: mail.subject,
          html,
          ...(mail.text ? { text: mail.text } : {}),
          ...(this.settings.replyTo ? { reply_to: this.settings.replyTo } : {}),
          tags: [{ name: 'template', value: mail.template }],
        },
        key,
      );
    }
  }

  /** POST to Resend with retries on rate limits and transient errors. */
  private async post(body: Record<string, unknown>, idempotencyKey?: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      let res: Response | null = null;
      let networkError: Error | null = null;
      try {
        res = await fetch(`${this.settings.resendApiUrl}/emails`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.settings.resendApiKey}`,
            'Content-Type': 'application/json',
            ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        });
      } catch (err) {
        networkError = err as Error;
      }

      if (res?.ok) return;
      const retryable = networkError !== null || res!.status === 429 || res!.status >= 500;
      if (!retryable || attempt >= MAX_ATTEMPTS) {
        const detail = networkError
          ? networkError.message
          : `${res!.status} ${((await res!.json().catch(() => ({}))) as { message?: string }).message ?? ''}`;
        throw new Error(`Resend rejected the email: ${detail}`.trim());
      }
      const retryAfter = Number(res?.headers.get('retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 500 * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, 10_000)));
    }
  }

  /** Drops addresses on the suppression list (hard bounces, spam complaints). */
  private async deliverable(to: string[]): Promise<string[]> {
    const unique = [...new Set(to.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (!unique.length) return [];
    const blocked = await this.suppressions.find({ where: { email: In(unique) }, select: { email: true } });
    if (!blocked.length) return unique;
    const skip = new Set(blocked.map((b) => b.email));
    this.logger.log(`Skipping ${skip.size} suppressed recipient(s)`);
    return unique.filter((e) => !skip.has(e));
  }

  private render(template: TemplateName, data: Record<string, unknown>): string {
    let compiled = this.templates.get(template);
    if (!compiled) {
      const source = readFileSync(join(this.templateDir, `${template}.ejs`), 'utf8');
      compiled = ejs.compile(source);
      this.templates.set(template, compiled);
    }
    return compiled(data);
  }
}

/** Plain-text alternative: shown by text-only clients and helps deliverability. */
function plainText(d: {
  appName: string;
  title: string;
  greeting: string;
  paragraphs: string[];
  actionUrl: string;
  actionLabel: string;
  details: { label: string; value: string }[];
  note: string;
  reason: string;
  unsubscribeUrl: string;
  supportEmail: string;
}): string {
  return [
    d.title,
    '',
    d.greeting,
    '',
    ...d.paragraphs.flatMap((p) => [p, '']),
    ...(d.details.length ? [...d.details.map((r) => `${r.label}: ${r.value}`), ''] : []),
    ...(d.actionUrl ? [`${d.actionLabel}: ${d.actionUrl}`, ''] : []),
    ...(d.note ? [d.note, ''] : []),
    '—',
    d.appName,
    d.reason,
    ...(d.unsubscribeUrl ? ['Unsubscribe from offers ' + d.unsubscribeUrl] : []),
    ...(d.supportEmail ? [`Questions? ${d.supportEmail}`] : []),
  ].join('\n');
}

import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Razorpay from 'razorpay';
import type { AppConfig } from '../../config/configuration.js';
import { hmacSha256Hex, safeEqual } from '../../common/utils/crypto.util.js';

export interface GatewayPayment {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  /** Razorpay's fee incl. GST, and the GST part (paise). Present once captured. */
  fee?: number | null;
  tax?: number | null;
}

@Injectable()
export class RazorpayService {
  private readonly logger = new Logger(RazorpayService.name);
  private readonly client: Razorpay | null;
  private readonly settings: AppConfig['razorpay'];

  constructor(config: ConfigService<AppConfig, true>) {
    this.settings = config.get('razorpay', { infer: true });
    this.client =
      this.settings.keyId && this.settings.keySecret
        ? new Razorpay({ key_id: this.settings.keyId, key_secret: this.settings.keySecret })
        : null;
    if (!this.client) this.logger.warn('Razorpay is not configured: only cash on delivery is available');
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  /** Public key id for Razorpay Checkout on the client. Never expose the secret. */
  get keyId(): string {
    return this.settings.keyId;
  }

  async createOrder(amount: number, currency: string, receipt: string, notes: Record<string, string>) {
    const order = await this.api().orders.create({ amount, currency, receipt, notes, payment_capture: true });
    return { id: order.id, amount: Number(order.amount), currency: order.currency };
  }

  async fetchPayment(paymentId: string): Promise<GatewayPayment> {
    const p = await this.api().payments.fetch(paymentId);
    return { id: p.id, order_id: String(p.order_id), amount: Number(p.amount), currency: p.currency, status: p.status };
  }

  /** Captured payments for a gateway order (used to recover from a missed webhook). */
  async fetchCapturedPayment(orderId: string): Promise<GatewayPayment | null> {
    const { items } = await this.api().orders.fetchPayments(orderId);
    const p = items.find((item) => item.status === 'captured');
    return p
      ? { id: p.id, order_id: String(p.order_id), amount: Number(p.amount), currency: p.currency, status: p.status }
      : null;
  }

  async refund(paymentId: string, amount: number, notes: Record<string, string>) {
    const refund = await this.api().payments.refund(paymentId, { amount, speed: 'normal', notes });
    return { id: refund.id, status: refund.status };
  }

  /** Checkout handler signature: HMAC_SHA256(order_id|payment_id, key_secret). */
  verifyPaymentSignature(orderId: string, paymentId: string, signature: string): boolean {
    if (!this.settings.keySecret) return false;
    return safeEqual(hmacSha256Hex(this.settings.keySecret, `${orderId}|${paymentId}`), signature);
  }

  /** Webhook signature over the exact raw request body. */
  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
    if (!this.settings.webhookSecret) return false;
    return safeEqual(hmacSha256Hex(this.settings.webhookSecret, rawBody), signature);
  }

  private api(): Razorpay {
    if (!this.client) throw new ServiceUnavailableException('Online payments are not available');
    return this.client;
  }

  // ---------------- Route (linked accounts, transfers, reversals) ----------------

  /** Step 1 of onboarding a seller to Route: a linked account (type "route"). */
  createLinkedAccount(body: Parameters<Razorpay['accounts']['create']>[0]) {
    return this.api().accounts.create(body);
  }

  /** Step 2: the stakeholder (PAN holder). Route allows exactly one. */
  createStakeholder(accountId: string, body: Parameters<Razorpay['stakeholders']['create']>[1]) {
    return this.api().stakeholders.create(accountId, body);
  }

  /** Step 3: request the Route product configuration. */
  requestRoute(accountId: string) {
    return this.api().products.requestProductConfiguration(accountId, { product_name: 'route', tnc_accepted: true });
  }

  /** Step 4 (and on bank changes): where the seller's money settles. */
  setRouteSettlement(
    accountId: string,
    productId: string,
    bank: { accountNumber: string; ifsc: string; beneficiaryName: string },
  ) {
    return this.api().products.edit(accountId, productId, {
      settlements: { account_number: bank.accountNumber, ifsc_code: bank.ifsc, beneficiary_name: bank.beneficiaryName },
      tnc_accepted: true,
    });
  }

  fetchRouteProduct(accountId: string, productId: string) {
    return this.api().products.fetch(accountId, productId);
  }

  /** Transfers from a captured payment to linked accounts (amounts in paise, INR only). */
  async transferFromPayment(
    paymentId: string,
    transfers: { account: string; amount: number; notes: Record<string, string>; onHold: boolean }[],
  ) {
    const res = await this.api().payments.transfer(paymentId, {
      transfers: transfers.map((t) => ({
        account: t.account,
        amount: t.amount,
        currency: 'INR',
        notes: t.notes,
        on_hold: t.onHold,
      })),
    });
    return res.items;
  }

  /** Hold until `until` (Unix seconds); Razorpay releases it automatically after that. */
  holdTransferUntil(transferId: string, until: number) {
    return this.api().transfers.edit(transferId, { on_hold: true, on_hold_until: until });
  }

  /** Partial or full reversal from the linked account back to the marketplace. */
  reverseTransfer(transferId: string, amount: number) {
    return this.api().transfers.reverse(transferId, { amount });
  }

  fetchTransfer(transferId: string) {
    return this.api().transfers.fetch(transferId);
  }
}

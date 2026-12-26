import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { hmacSha256Hex, safeEqual } from '../../common/utils/crypto.util.js';

export interface BankDetails {
  accountHolderName: string;
  accountNumber: string;
  ifsc: string;
}

export interface RazorpayXPayout {
  id: string;
  status: string;
  utr?: string | null;
  reference_id?: string | null;
  failure_reason?: string | null;
  status_details?: { description?: string | null } | null;
}

const API = 'https://api.razorpay.com/v1';
/** IMPS is instant up to ₹5,00,000; larger amounts go by NEFT. */
const IMPS_LIMIT = 5_00_000_00;

/**
 * RazorpayX Payouts (bank transfers to vendors). Enabled when RAZORPAYX_ACCOUNT_NUMBER is set.
 * Uses the same key id/secret as Razorpay Payments.
 */
@Injectable()
export class RazorpayXService {
  private readonly logger = new Logger(RazorpayXService.name);
  private readonly settings: AppConfig['razorpay'];

  constructor(config: ConfigService<AppConfig, true>) {
    this.settings = config.get('razorpay', { infer: true });
    if (!this.enabled) this.logger.log('RazorpayX not configured: vendor payouts are manual (finance marks them paid)');
  }

  get enabled(): boolean {
    return Boolean(this.settings.xAccountNumber && this.settings.keyId && this.settings.keySecret);
  }

  async createContact(vendor: { id: string; storeName: string; contactEmail: string; contactPhone: string }) {
    const contact = await this.call<{ id: string }>('POST', '/contacts', {
      name: vendor.storeName.slice(0, 50),
      email: vendor.contactEmail,
      contact: vendor.contactPhone.replace(/^\+/, ''),
      type: 'vendor',
      reference_id: vendor.id,
    });
    return contact.id;
  }

  async createFundAccount(contactId: string, bank: BankDetails) {
    const account = await this.call<{ id: string }>('POST', '/fund_accounts', {
      contact_id: contactId,
      account_type: 'bank_account',
      bank_account: { name: bank.accountHolderName, ifsc: bank.ifsc, account_number: bank.accountNumber },
    });
    return account.id;
  }

  /** Idempotent on our payout id: retrying the same payout never sends money twice. */
  createPayout(payoutId: string, fundAccountId: string, amount: number, currency: string) {
    return this.call<RazorpayXPayout>(
      'POST',
      '/payouts',
      {
        account_number: this.settings.xAccountNumber,
        fund_account_id: fundAccountId,
        amount,
        currency,
        mode: amount <= IMPS_LIMIT ? 'IMPS' : 'NEFT',
        purpose: 'payout',
        queue_if_low_balance: true,
        reference_id: payoutId,
        narration: 'Marketplace payout',
      },
      { 'X-Payout-Idempotency': payoutId },
    );
  }

  verifyWebhookSignature(rawBody: Buffer, signature: string): boolean {
    if (!this.settings.xWebhookSecret) return false;
    return safeEqual(hmacSha256Hex(this.settings.xWebhookSecret, rawBody), signature);
  }

  private async call<T>(method: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
    if (!this.enabled) throw new ServiceUnavailableException('Automatic payouts are not configured');
    const auth = Buffer.from(`${this.settings.keyId}:${this.settings.keySecret}`).toString('base64');
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
    if (!res.ok) {
      throw new Error(`RazorpayX ${path} failed (${res.status}): ${data.error?.description ?? 'unknown error'}`);
    }
    return data;
  }
}

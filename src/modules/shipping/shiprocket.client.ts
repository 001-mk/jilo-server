import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { safeEqual } from '../../common/utils/crypto.util.js';
import { CacheService } from '../infra/cache.service.js';

const TOKEN_CACHE_KEY = 'shiprocket:token';
/** Shiprocket tokens last 10 days; refresh well before. */
const TOKEN_TTL_SECONDS = 8 * 24 * 60 * 60;

export interface ShiprocketPickupLocation {
  pickup_location: string;
  name: string;
  email: string;
  phone: string;
  address: string;
  address_2?: string;
  city: string;
  state: string;
  country: string;
  pin_code: string;
}

export interface ShiprocketOrderItem {
  name: string;
  sku: string;
  units: number;
  /** Rupees (not paise). */
  selling_price: number;
  discount?: number;
  tax?: number;
}

export interface ShiprocketOrderInput {
  order_id: string;
  order_date: string;
  pickup_location: string;
  billing_customer_name: string;
  billing_last_name: string;
  billing_address: string;
  billing_address_2?: string;
  billing_city: string;
  billing_pincode: string;
  billing_state: string;
  billing_country: string;
  billing_email: string;
  billing_phone: string;
  shipping_is_billing: boolean;
  order_items: ShiprocketOrderItem[];
  payment_method: 'Prepaid' | 'COD';
  shipping_charges: number;
  sub_total: number;
  length: number;
  breadth: number;
  height: number;
  /** Kilograms. */
  weight: number;
}

export interface CourierOption {
  courierId: number;
  courierName: string;
  rate: number;
  etdDays: number | null;
  cod: boolean;
}

/** Thin, typed client for the Shiprocket external API. */
@Injectable()
export class ShiprocketClient {
  private readonly logger = new Logger(ShiprocketClient.name);
  private readonly settings: AppConfig['courier']['shiprocket'];

  constructor(
    private readonly cache: CacheService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.settings = config.get('courier', { infer: true }).shiprocket;
  }

  get configured(): boolean {
    return Boolean(this.settings.email && this.settings.password);
  }

  addPickupLocation(location: ShiprocketPickupLocation) {
    return this.request<unknown>('POST', '/settings/company/addpickup', location);
  }

  async createOrder(input: ShiprocketOrderInput) {
    const res = await this.request<{ order_id: number; shipment_id: number; status?: string }>(
      'POST',
      '/orders/create/adhoc',
      input,
    );
    if (!res.shipment_id) throw new Error('Shiprocket did not return a shipment id');
    return { providerOrderId: String(res.order_id), providerShipmentId: String(res.shipment_id) };
  }

  async assignAwb(shipmentId: string) {
    const res = await this.request<{
      awb_assign_status?: number;
      response?: { data?: { awb_code?: string; courier_name?: string; courier_company_id?: number } };
      message?: string;
    }>('POST', '/courier/assign/awb', { shipment_id: Number(shipmentId) });
    const data = res.response?.data;
    if (res.awb_assign_status !== 1 || !data?.awb_code) {
      throw new Error(`AWB not assigned: ${res.message ?? 'no courier available'}`);
    }
    return { awb: data.awb_code, courierName: data.courier_name ?? null };
  }

  async schedulePickup(shipmentId: string) {
    const res = await this.request<{ pickup_status?: number; response?: { pickup_scheduled_date?: string } }>(
      'POST',
      '/courier/generate/pickup',
      { shipment_id: [Number(shipmentId)] },
    );
    const date = res.response?.pickup_scheduled_date;
    return { pickupScheduledAt: date ? new Date(date) : null };
  }

  async generateLabel(shipmentId: string) {
    const res = await this.request<{ label_created?: number; label_url?: string }>('POST', '/courier/generate/label', {
      shipment_id: [Number(shipmentId)],
    });
    return res.label_url ?? null;
  }

  cancelOrder(providerOrderId: string) {
    return this.request<unknown>('POST', '/orders/cancel', { ids: [Number(providerOrderId)] });
  }

  async track(awb: string) {
    const res = await this.request<{
      tracking_data?: {
        track_url?: string;
        etd?: string;
        shipment_track_activities?: {
          date: string;
          activity?: string;
          location?: string;
          'sr-status-label'?: string;
          status?: string;
        }[];
      };
    }>('GET', `/courier/track/awb/${encodeURIComponent(awb)}`);
    return res.tracking_data ?? {};
  }

  async serviceability(
    pickupPincode: string,
    deliveryPincode: string,
    weightKg: number,
    cod: boolean,
  ): Promise<CourierOption[]> {
    const params = new URLSearchParams({
      pickup_postcode: pickupPincode,
      delivery_postcode: deliveryPincode,
      weight: String(weightKg),
      cod: cod ? '1' : '0',
    });
    const res = await this.request<{
      data?: {
        available_courier_companies?: {
          courier_company_id: number;
          courier_name: string;
          rate: number;
          estimated_delivery_days?: string | number;
          cod?: number;
        }[];
      };
    }>('GET', `/courier/serviceability/?${params.toString()}`);
    return (res.data?.available_courier_companies ?? []).map((c) => ({
      courierId: c.courier_company_id,
      courierName: c.courier_name,
      rate: Math.round(Number(c.rate) * 100),
      etdDays: c.estimated_delivery_days ? Number(c.estimated_delivery_days) : null,
      cod: c.cod === 1,
    }));
  }

  /** Shiprocket sends the token you configured in its webhook settings as the x-api-key header. */
  verifyWebhookToken(token: string | undefined): boolean {
    return Boolean(this.settings.webhookToken && token && safeEqual(token, this.settings.webhookToken));
  }

  // ---------------------------------------------------------------------------

  private async request<T>(method: 'GET' | 'POST', path: string, body?: unknown, retried = false): Promise<T> {
    if (!this.configured) throw new ServiceUnavailableException('Courier integration is not configured');
    const token = await this.token();
    const res = await fetch(`${this.settings.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && !retried) {
      await this.cache.del(TOKEN_CACHE_KEY);
      return this.request<T>(method, path, body, true);
    }
    const data = (await res.json().catch(() => ({}))) as T & { message?: string };
    if (!res.ok) throw new Error(`Shiprocket ${path} failed (${res.status}): ${data.message ?? 'unknown error'}`);
    return data;
  }

  private async token(): Promise<string> {
    return this.cache.wrap(TOKEN_CACHE_KEY, TOKEN_TTL_SECONDS, async () => {
      const res = await fetch(`${this.settings.baseUrl}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: this.settings.email, password: this.settings.password }),
        signal: AbortSignal.timeout(15_000),
      });
      const data = (await res.json().catch(() => ({}))) as { token?: string; message?: string };
      if (!res.ok || !data.token) {
        this.logger.error(`Shiprocket login failed: ${data.message ?? res.status}`);
        throw new ServiceUnavailableException('Courier service login failed');
      }
      return data.token;
    });
  }
}

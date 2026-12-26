import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { CacheService } from '../infra/cache.service.js';
import { ShiprocketClient, type CourierOption } from './shiprocket.client.js';

export interface ServiceabilityResult {
  serviceable: boolean;
  codAvailable: boolean;
  fastestDays: number | null;
  /** Cheapest courier rate in minor units (informational; customers pay the configured shipping fee). */
  cheapestRate: number | null;
  /** False when the courier API could not be reached and the check was skipped. */
  checked: boolean;
}

const PINCODE = /^[1-9][0-9]{5}$/;
const CACHE_TTL_SECONDS = 6 * 60 * 60;

@Injectable()
export class ServiceabilityService {
  private readonly logger = new Logger(ServiceabilityService.name);
  private readonly enabled: boolean;

  constructor(
    private readonly shiprocket: ShiprocketClient,
    private readonly cache: CacheService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.enabled = config.get('courier', { infer: true }).provider === 'shiprocket' && shiprocket.configured;
  }

  /** Can a parcel go from the seller's pincode to the customer's? Cached; fails open on API errors. */
  async check(
    pickupPincode: string,
    deliveryPincode: string,
    weightGrams: number,
    cod: boolean,
  ): Promise<ServiceabilityResult> {
    const open: ServiceabilityResult = {
      serviceable: true,
      codAvailable: true,
      fastestDays: null,
      cheapestRate: null,
      checked: false,
    };
    if (!this.enabled || !PINCODE.test(pickupPincode) || !PINCODE.test(deliveryPincode)) return open;

    const weightKg = Math.max(0.1, Math.ceil(weightGrams / 100) / 10);
    const key = `serviceability:${pickupPincode}:${deliveryPincode}:${weightKg}:${cod ? 1 : 0}`;
    try {
      const options = await this.cache.wrap<CourierOption[]>(key, CACHE_TTL_SECONDS, () =>
        this.shiprocket.serviceability(pickupPincode, deliveryPincode, weightKg, cod),
      );
      const usable = cod ? options.filter((o) => o.cod) : options;
      return {
        serviceable: usable.length > 0,
        codAvailable: options.some((o) => o.cod),
        fastestDays: usable.reduce<number | null>(
          (min, o) => (o.etdDays !== null && (min === null || o.etdDays < min) ? o.etdDays : min),
          null,
        ),
        cheapestRate: usable.length ? Math.min(...usable.map((o) => o.rate)) : null,
        checked: true,
      };
    } catch (err) {
      // A courier API outage must not stop sales: allow the order and let the seller ship manually.
      this.logger.warn(
        `Serviceability check skipped (${pickupPincode}->${deliveryPincode}): ${(err as Error).message}`,
      );
      return open;
    }
  }

  async assertDeliverable(
    storeName: string,
    pickupPincode: string,
    deliveryPincode: string,
    weightGrams: number,
    cod: boolean,
  ) {
    const result = await this.check(pickupPincode, deliveryPincode, weightGrams, cod);
    if (!result.serviceable) {
      throw new BadRequestException(
        cod
          ? `"${storeName}" cannot deliver cash-on-delivery orders to pincode ${deliveryPincode}. Try online payment.`
          : `"${storeName}" cannot deliver to pincode ${deliveryPincode} yet.`,
      );
    }
  }
}

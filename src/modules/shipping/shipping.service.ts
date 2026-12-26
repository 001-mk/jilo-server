import { recordIntegrationFailure } from '../trust/integration-monitor.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, In } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { PaymentMethod, VendorOrderStatus } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { ProductVariant } from '../catalog/entities/product-variant.entity.js';
import { Order } from '../orders/entities/order.entity.js';
import { OrderItem } from '../orders/entities/order-item.entity.js';
import { VendorOrder } from '../orders/entities/vendor-order.entity.js';
import { OrdersService } from '../orders/orders.service.js';
import { Vendor } from '../vendors/vendor.entity.js';
import { mapCourierStatus } from './courier-status.js';
import { Shipment, ShipmentEvent, ShipmentStatus } from './shipment.entity.js';
import { ShiprocketClient } from './shiprocket.client.js';
import type { CreateShipmentDto } from './shipping.dto.js';

interface ShiprocketWebhook {
  awb?: string | number;
  current_status?: string;
  current_timestamp?: string;
  etd?: string;
  scans?: { date?: string; activity?: string; location?: string; 'sr-status-label'?: string; status?: string }[];
}

/** Statuses after which a booking can no longer be cancelled at the courier. */
const NON_CANCELLABLE = new Set([
  ShipmentStatus.IN_TRANSIT,
  ShipmentStatus.OUT_FOR_DELIVERY,
  ShipmentStatus.DELIVERED,
  ShipmentStatus.RTO_INITIATED,
  ShipmentStatus.RTO_DELIVERED,
]);
const toRupees = (minor: number) => Math.round(minor) / 100;
const phone10 = (phone: string) => phone.replace(/\D/g, '').slice(-10);
const DEFAULT_BOX_CM = 10;

@Injectable()
export class ShippingService implements OnModuleInit {
  private readonly logger = new Logger(ShippingService.name);
  private readonly provider: 'manual' | 'shiprocket';
  private readonly defaultWeightGrams: number;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly shiprocket: ShiprocketClient,
    private readonly orders: OrdersService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    const courier = config.get('courier', { infer: true });
    this.provider = courier.provider;
    this.defaultWeightGrams = courier.defaultWeightGrams;
  }

  onModuleInit(): void {
    this.orders.onVendorOrderCancelled((id) => this.cancelAtCourier(id));
  }

  private get shipments() {
    return this.dataSource.getRepository(Shipment);
  }

  /**
   * Books the parcel with the courier: order → AWB → label → pickup. Each step is saved as it
   * succeeds, so calling again after a failure resumes where it stopped instead of double-booking.
   */
  async createShipment(vendor: VendorContext, vendorOrderId: string, dto: CreateShipmentDto, req: Request) {
    if (this.provider !== 'shiprocket') {
      throw new BadRequestException(
        'Automatic courier booking is off. Set the carrier and tracking number on the order instead.',
      );
    }
    const vo = await this.dataSource
      .getRepository(VendorOrder)
      .findOne({ where: { id: vendorOrderId, vendorId: vendor.id }, relations: { order: true, items: true } });
    if (!vo) throw new NotFoundException('Order not found');
    if (vo.deliveryMode === 'local') {
      throw new BadRequestException(
        'This package is delivered locally: assign a delivery partner instead of a courier',
      );
    }
    if (![VendorOrderStatus.CONFIRMED, VendorOrderStatus.PROCESSING].includes(vo.status)) {
      throw new BadRequestException('Confirm the order before booking a courier');
    }

    let shipment = await this.shipments.findOneBy({ vendorOrderId: vo.id });
    // Fully booked already → refuse; partly booked (a step failed) → resume below.
    if (shipment && shipment.status !== ShipmentStatus.CANCELLED && shipment.pickupScheduledAt) {
      throw new ConflictException('A courier is already booked for this order');
    }
    if (!shipment || shipment.status === ShipmentStatus.CANCELLED) {
      const pkg = await this.packageFor(vo.items, dto);
      if (shipment) await this.shipments.delete(shipment.id);
      shipment = await this.shipments.save(
        this.shipments.create({ vendorOrderId: vo.id, provider: 'shiprocket', ...pkg }),
      );
    }

    try {
      const pickupLocation = await this.ensurePickupLocation(vendor.id);
      if (!shipment.providerShipmentId) {
        const created = await this.shiprocket.createOrder(
          this.orderPayload(vo, vo.order, vo.items, shipment, pickupLocation),
        );
        await this.shipments.update(shipment.id, created);
        Object.assign(shipment, created);
      }
      if (!shipment.awb) {
        const { awb, courierName } = await this.shiprocket.assignAwb(shipment.providerShipmentId!);
        await this.shipments.update(shipment.id, { awb, courierName, status: ShipmentStatus.AWB_ASSIGNED });
        Object.assign(shipment, { awb, courierName, status: ShipmentStatus.AWB_ASSIGNED });
        await this.dataSource.getRepository(VendorOrder).update(vo.id, { carrier: courierName, trackingNumber: awb });
        if (vo.status === VendorOrderStatus.CONFIRMED) {
          await this.orders.applyCourierStatus(
            vo.id,
            VendorOrderStatus.PROCESSING,
            `Courier booked: ${courierName ?? ''} ${awb}`.trim(),
          );
        }
      }
      if (!shipment.labelUrl) {
        const labelUrl = await this.shiprocket.generateLabel(shipment.providerShipmentId!);
        await this.shipments.update(shipment.id, { labelUrl });
        shipment.labelUrl = labelUrl;
      }
      if (!shipment.pickupScheduledAt) {
        const { pickupScheduledAt } = await this.shiprocket.schedulePickup(shipment.providerShipmentId!);
        await this.shipments.update(shipment.id, {
          pickupScheduledAt,
          status: ShipmentStatus.PICKUP_SCHEDULED,
          error: null,
        });
      }
      this.audit.record({
        action: 'shipping.booked',
        entityType: 'vendor_order',
        entityId: vo.id,
        metadata: { awb: shipment.awb },
        req,
      });
    } catch (err) {
      const message = (err as Error).message.slice(0, 300);
      this.logger.error(`Courier booking failed for ${vo.vendorOrderNumber}: ${message}`);
      recordIntegrationFailure('shiprocket', 'book', message, vo.vendorOrderNumber);
      await this.shipments.update(shipment.id, { error: message });
      throw new BadRequestException(`Courier booking did not complete: ${message}. You can retry.`);
    }
    return this.shipments.findOneByOrFail({ id: shipment.id });
  }

  async vendorShipment(vendor: VendorContext, vendorOrderId: string) {
    const owned = await this.dataSource
      .getRepository(VendorOrder)
      .exists({ where: { id: vendorOrderId, vendorId: vendor.id } });
    if (!owned) throw new NotFoundException('Order not found');
    return this.withEvents(await this.shipments.findOneBy({ vendorOrderId }));
  }

  /** Customer tracking for every parcel of an order. */
  async trackOrder(userId: string, orderId: string) {
    const order = await this.dataSource
      .getRepository(Order)
      .findOne({ where: { id: orderId, userId }, relations: { vendorOrders: { vendor: true } } });
    if (!order) throw new NotFoundException('Order not found');
    const shipments = await this.shipments.findBy({ vendorOrderId: In(order.vendorOrders.map((v) => v.id)) });
    const byVo = new Map(shipments.map((s) => [s.vendorOrderId, s]));
    return Promise.all(
      order.vendorOrders.map(async (vo) => {
        const s = byVo.get(vo.id);
        return {
          vendorOrderId: vo.id,
          vendorOrderNumber: vo.vendorOrderNumber,
          storeName: vo.vendor.storeName,
          status: vo.status,
          carrier: vo.carrier,
          trackingNumber: vo.trackingNumber,
          shipment: s
            ? {
                status: s.status,
                courierName: s.courierName,
                awb: s.awb,
                trackingUrl: s.trackingUrl,
                expectedDeliveryAt: s.expectedDeliveryAt,
                events: await this.events(s.id),
              }
            : null,
        };
      }),
    );
  }

  /** Shiprocket tracking webhook. Idempotent: scans are unique and status moves only forward. */
  async handleWebhook(token: string | undefined, body: ShiprocketWebhook) {
    if (!this.shiprocket.verifyWebhookToken(token)) throw new ForbiddenException('Invalid webhook token');
    const awb = body.awb !== undefined ? String(body.awb) : '';
    if (!awb) return { received: true };
    const shipment = await this.shipments.findOneBy({ awb });
    if (!shipment) return { received: true };

    for (const scan of body.scans ?? []) {
      const raw = (scan['sr-status-label'] ?? scan.activity ?? scan.status ?? '').slice(0, 80);
      const occurredAt = scan.date ? new Date(scan.date) : null;
      if (!raw || !occurredAt || Number.isNaN(occurredAt.getTime())) continue;
      await this.dataSource
        .createQueryBuilder()
        .insert()
        .into(ShipmentEvent)
        .values({
          shipmentId: shipment.id,
          rawStatus: raw,
          description: scan.activity?.slice(0, 300) ?? null,
          location: scan.location?.slice(0, 120) ?? null,
          occurredAt,
        })
        .orIgnore()
        .execute();
    }

    const raw = body.current_status ?? '';
    const mapped = mapCourierStatus(raw);
    if (mapped) {
      const etd = body.etd ? new Date(body.etd) : null;
      await this.shipments.update(shipment.id, {
        status: mapped.shipment,
        rawStatus: raw.slice(0, 80),
        lastEventAt: new Date(),
        ...(etd && !Number.isNaN(etd.getTime()) ? { expectedDeliveryAt: etd } : {}),
      });
      if (mapped.order) {
        await this.orders.applyCourierStatus(shipment.vendorOrderId, mapped.order, `Courier: ${raw}`);
      }
    }
    return { received: true };
  }

  /** Called when a vendor order is cancelled: void the courier booking if the parcel has not moved. */
  async cancelAtCourier(vendorOrderId: string): Promise<void> {
    const shipment = await this.shipments.findOneBy({ vendorOrderId });
    if (!shipment || shipment.status === ShipmentStatus.CANCELLED || NON_CANCELLABLE.has(shipment.status)) return;
    if (shipment.providerOrderId) await this.shiprocket.cancelOrder(shipment.providerOrderId);
    await this.shipments.update(shipment.id, { status: ShipmentStatus.CANCELLED });
  }

  // ---------------------------------------------------------------------------

  /** Registers the vendor's address as a Shiprocket pickup location the first time it is needed. */
  private async ensurePickupLocation(vendorId: string): Promise<string> {
    const repo = this.dataSource.getRepository(Vendor);
    const vendor = await repo.findOneByOrFail({ id: vendorId });
    if (vendor.courierPickupLocation) return vendor.courierPickupLocation;
    const name = `V-${vendor.slug}`.slice(0, 36);
    await this.shiprocket.addPickupLocation({
      pickup_location: name,
      name: vendor.storeName.slice(0, 60),
      email: vendor.contactEmail,
      phone: phone10(vendor.contactPhone),
      address: vendor.address.line1,
      address_2: vendor.address.line2 ?? undefined,
      city: vendor.address.city,
      state: vendor.address.state,
      country: 'India',
      pin_code: vendor.address.postalCode,
    });
    await repo.update(vendorId, { courierPickupLocation: name });
    return name;
  }

  private async packageFor(items: OrderItem[], dto: CreateShipmentDto) {
    const variants = await this.dataSource
      .getRepository(ProductVariant)
      .findBy({ id: In(items.map((i) => i.variantId)) });
    const byId = new Map(variants.map((v) => [v.id, v]));
    const known = items.map((i) => (byId.get(i.variantId)?.weightGrams ?? 0) * i.quantity);
    const computed = known.reduce((a, b) => a + b, 0);
    const dim = (pick: (v: ProductVariant) => number | null) =>
      Math.max(DEFAULT_BOX_CM, ...variants.map((v) => pick(v) ?? 0));
    return {
      weightGrams: dto.weightGrams ?? (computed > 0 ? computed : this.defaultWeightGrams),
      lengthCm: dto.lengthCm ?? dim((v) => v.lengthCm),
      breadthCm: dto.breadthCm ?? dim((v) => v.breadthCm),
      heightCm: dto.heightCm ?? dim((v) => v.heightCm),
    };
  }

  private orderPayload(vo: VendorOrder, order: Order, items: OrderItem[], pkg: Shipment, pickupLocation: string) {
    const a = order.shippingAddress;
    const [first, ...rest] = a.fullName.trim().split(/\s+/);
    return {
      order_id: vo.vendorOrderNumber,
      order_date: (order.placedAt ?? order.createdAt).toISOString().slice(0, 16).replace('T', ' '),
      pickup_location: pickupLocation,
      billing_customer_name: first ?? a.fullName,
      billing_last_name: rest.join(' ') || '.',
      billing_address: a.line1,
      billing_address_2: [a.line2, a.landmark].filter(Boolean).join(', ') || undefined,
      billing_city: a.city,
      billing_pincode: a.postalCode,
      billing_state: a.state,
      billing_country: 'India',
      billing_email: order.contactEmail,
      billing_phone: phone10(a.phone),
      shipping_is_billing: true,
      order_items: items.map((i) => ({
        name: `${i.productName} (${i.variantTitle})`.slice(0, 200),
        sku: i.variantSku,
        units: i.quantity,
        selling_price: toRupees(i.lineTotal / i.quantity),
        tax: Number(i.taxRate),
      })),
      payment_method: order.paymentMethod === PaymentMethod.COD ? ('COD' as const) : ('Prepaid' as const),
      shipping_charges: toRupees(vo.shippingTotal),
      // Units cancelled before shipping are not collected (cash on delivery) or declared.
      sub_total: toRupees(vo.total - (vo.cancelledAmount ?? 0)),
      length: pkg.lengthCm,
      breadth: pkg.breadthCm,
      height: pkg.heightCm,
      weight: Math.max(0.1, pkg.weightGrams / 1000),
    };
  }

  private events(shipmentId: string) {
    return this.dataSource
      .getRepository(ShipmentEvent)
      .find({ where: { shipmentId }, order: { occurredAt: 'DESC' }, take: 50 });
  }

  private async withEvents(shipment: Shipment | null) {
    if (!shipment) return null;
    return { ...shipment, events: await this.events(shipment.id) };
  }
}

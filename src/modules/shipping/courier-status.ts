import { VendorOrderStatus } from '../../common/enums.js';
import { ShipmentStatus } from './shipment.entity.js';

export interface MappedStatus {
  shipment: ShipmentStatus;
  /** Vendor-order status this courier status implies, if any. */
  order: VendorOrderStatus | null;
}

/**
 * Maps courier status text (Shiprocket / most Indian couriers) to our states.
 * Order matters: RTO and "undelivered" checks come before plain "delivered".
 */
export function mapCourierStatus(raw: string): MappedStatus | null {
  const s = raw.trim().toUpperCase().replace(/[_-]+/g, ' ');
  if (!s) return null;

  if (/\bRTO\b.*\bDELIVERED\b|RETURN(ED)? (TO ORIGIN|DELIVERED)/.test(s)) {
    return { shipment: ShipmentStatus.RTO_DELIVERED, order: VendorOrderStatus.RETURNED };
  }
  if (/\bRTO\b|RETURN TO ORIGIN|RETURN INITIATED/.test(s)) {
    return { shipment: ShipmentStatus.RTO_INITIATED, order: null };
  }
  if (/\bCANCEL/.test(s)) return { shipment: ShipmentStatus.CANCELLED, order: null };
  if (/UNDELIVERED|\bNDR\b|DELIVERY FAILED|NOT DELIVERED|FAILED DELIVERY/.test(s)) {
    return { shipment: ShipmentStatus.UNDELIVERED, order: null };
  }
  if (/OUT FOR DELIVERY/.test(s)) {
    return { shipment: ShipmentStatus.OUT_FOR_DELIVERY, order: VendorOrderStatus.OUT_FOR_DELIVERY };
  }
  if (/\bDELIVERED\b/.test(s)) return { shipment: ShipmentStatus.DELIVERED, order: VendorOrderStatus.DELIVERED };
  if (/PICKED UP|IN TRANSIT|SHIPPED|REACHED|DISPATCHED|MISROUTED|DESTINATION HUB|OUT FOR PICKUP COMPLETED/.test(s)) {
    return { shipment: ShipmentStatus.IN_TRANSIT, order: VendorOrderStatus.SHIPPED };
  }
  if (/PICKUP (SCHEDULED|GENERATED|QUEUED)|OUT FOR PICKUP/.test(s)) {
    return { shipment: ShipmentStatus.PICKUP_SCHEDULED, order: null };
  }
  if (/AWB ASSIGNED|MANIFEST/.test(s)) return { shipment: ShipmentStatus.AWB_ASSIGNED, order: null };
  return null;
}

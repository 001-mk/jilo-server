import { VendorOrderStatus } from '../../common/enums.js';
import { courierPath } from '../orders/order-status.js';
import { mapCourierStatus } from './courier-status.js';
import { ShipmentStatus } from './shipment.entity.js';

describe('mapCourierStatus', () => {
  it.each([
    ['PICKED UP', ShipmentStatus.IN_TRANSIT, VendorOrderStatus.SHIPPED],
    ['In Transit', ShipmentStatus.IN_TRANSIT, VendorOrderStatus.SHIPPED],
    ['REACHED AT DESTINATION HUB', ShipmentStatus.IN_TRANSIT, VendorOrderStatus.SHIPPED],
    ['OUT FOR DELIVERY', ShipmentStatus.OUT_FOR_DELIVERY, VendorOrderStatus.OUT_FOR_DELIVERY],
    ['DELIVERED', ShipmentStatus.DELIVERED, VendorOrderStatus.DELIVERED],
    ['RTO DELIVERED', ShipmentStatus.RTO_DELIVERED, VendorOrderStatus.RETURNED],
    ['RTO_INITIATED', ShipmentStatus.RTO_INITIATED, null],
    ['UNDELIVERED', ShipmentStatus.UNDELIVERED, null],
    ['CANCELED', ShipmentStatus.CANCELLED, null],
    ['PICKUP SCHEDULED', ShipmentStatus.PICKUP_SCHEDULED, null],
    ['AWB ASSIGNED', ShipmentStatus.AWB_ASSIGNED, null],
  ])('maps "%s"', (raw, shipment, order) => {
    expect(mapCourierStatus(raw)).toEqual({ shipment, order });
  });

  it('never treats "undelivered" or "RTO delivered" as delivered', () => {
    expect(mapCourierStatus('UNDELIVERED')?.order).not.toBe(VendorOrderStatus.DELIVERED);
    expect(mapCourierStatus('RTO DELIVERED')?.order).toBe(VendorOrderStatus.RETURNED);
  });

  it('ignores unknown text', () => {
    expect(mapCourierStatus('SOMETHING NEW')).toBeNull();
  });
});

describe('courierPath', () => {
  it('walks every legal step forward', () => {
    expect(courierPath(VendorOrderStatus.PROCESSING, VendorOrderStatus.DELIVERED)).toEqual([
      VendorOrderStatus.SHIPPED,
      VendorOrderStatus.OUT_FOR_DELIVERY,
      VendorOrderStatus.DELIVERED,
    ]);
  });

  it('never moves backwards or from pending', () => {
    expect(courierPath(VendorOrderStatus.DELIVERED, VendorOrderStatus.SHIPPED)).toEqual([]);
    expect(courierPath(VendorOrderStatus.PENDING, VendorOrderStatus.SHIPPED)).toEqual([]);
  });

  it('returns only from shipped states', () => {
    expect(courierPath(VendorOrderStatus.SHIPPED, VendorOrderStatus.RETURNED)).toEqual([VendorOrderStatus.RETURNED]);
    expect(courierPath(VendorOrderStatus.PROCESSING, VendorOrderStatus.RETURNED)).toEqual([]);
  });
});

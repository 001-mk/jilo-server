import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrdersModule } from '../orders/orders.module.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { Shipment, ShipmentEvent } from './shipment.entity.js';
import { ShippingController, VendorShippingController } from './shipping.controller.js';
import { ShippingService } from './shipping.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Shipment, ShipmentEvent]), OrdersModule],
  controllers: [ShippingController, VendorShippingController],
  providers: [ShippingService, ApprovedVendorGuard],
})
export class ShippingModule {}

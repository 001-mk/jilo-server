import { OrdersModule } from '../orders/orders.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { User } from '../users/entities/user.entity.js';
import { ApprovedVendorGuard } from './approved-vendor.guard.js';
import { Vendor } from './vendor.entity.js';
import { AdminVendorsController, VendorsController } from './vendors.controller.js';
import { VendorsService } from './vendors.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Vendor, User]), CatalogModule, OrdersModule],
  controllers: [VendorsController, AdminVendorsController],
  providers: [VendorsService, ApprovedVendorGuard],
  exports: [VendorsService],
})
export class VendorsModule {}

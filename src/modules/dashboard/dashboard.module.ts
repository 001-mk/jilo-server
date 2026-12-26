import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CatalogModule } from '../catalog/catalog.module.js';
import { Order } from '../orders/entities/order.entity.js';
import { VendorOrder } from '../orders/entities/vendor-order.entity.js';
import { User } from '../users/entities/user.entity.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { Vendor } from '../vendors/vendor.entity.js';
import { DashboardPageController } from './dashboard-page.controller.js';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Order, VendorOrder, User, Vendor]), CatalogModule],
  controllers: [DashboardController, DashboardPageController],
  providers: [DashboardService, ApprovedVendorGuard],
})
export class DashboardModule {}

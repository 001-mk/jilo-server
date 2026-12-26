import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CouponRedemption } from './coupon-redemption.entity.js';
import { Coupon } from './coupon.entity.js';
import { AdminCouponsController, PublicCouponsController, VendorCouponsController } from './coupons.controller.js';
import { CouponsService } from './coupons.service.js';

@Module({
  imports: [TypeOrmModule.forFeature([Coupon, CouponRedemption])],
  controllers: [PublicCouponsController, AdminCouponsController, VendorCouponsController],
  providers: [CouponsService, ApprovedVendorGuard],
  exports: [CouponsService],
})
export class CouponsModule {}

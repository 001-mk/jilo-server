import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentUser, CurrentVendor, Public, Roles, Can } from '../../common/decorators.js';
import { EdgeCache } from '../infra/cache-control.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CreateCouponDto, UpdateCouponDto } from './coupon.dto.js';
import { CouponsService } from './coupons.service.js';

@ApiTags('coupons')
@Controller('coupons')
export class PublicCouponsController {
  constructor(private readonly coupons: CouponsService) {}

  /** Offers to advertise on a product page (pass the product's vendorId) or site-wide. */
  @Public()
  @EdgeCache(120)
  @Get('offers')
  offers(@Query('vendorId', new ParseUUIDPipe({ optional: true })) vendorId?: string) {
    return this.coupons.publicOffers(vendorId);
  }
}

@ApiTags('admin / coupons')
@Controller('admin/coupons')
export class AdminCouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Roles(...STAFF_ROLES)
  @Can('coupons.view')
  @Get()
  list() {
    return this.coupons.list(null);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage')
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateCouponDto) {
    return this.coupons.create(null, user.id, dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('coupons.manage')
  @Patch(':id')
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCouponDto) {
    return this.coupons.update(null, id, dto);
  }

  @Roles(...STAFF_ROLES)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('coupons.manage')
  @Delete(':id')
  remove(@Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.remove(null, id);
  }
}

@ApiTags('vendor / coupons')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/coupons')
export class VendorCouponsController {
  constructor(private readonly coupons: CouponsService) {}

  @Can('store.coupons')
  @Get()
  list(@CurrentVendor() vendor: VendorContext) {
    return this.coupons.list(vendor.id);
  }

  @Can('store.coupons')
  @Post()
  create(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Body() dto: CreateCouponDto) {
    return this.coupons.create(vendor.id, user.id, dto);
  }

  @Can('store.coupons')
  @Patch(':id')
  update(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateCouponDto) {
    return this.coupons.update(vendor.id, id, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('store.coupons')
  @Delete(':id')
  remove(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.coupons.remove(vendor.id, id);
  }
}

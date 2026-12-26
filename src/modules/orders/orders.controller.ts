import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, CurrentVendor, Roles, Can } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CheckoutService } from './checkout.service.js';
import {
  AdminOrderQueryDto,
  CancelOrderDto,
  CheckoutDto,
  CheckoutPreviewDto,
  OrderQueryDto,
  UpdateVendorOrderStatusDto,
  RiskReviewDto,
  ChangeOrderAddressDto,
  VendorOrderQueryDto,
} from './dto/orders.dto.js';
import { OrdersService } from './orders.service.js';

@ApiTags('checkout')
@Controller('checkout')
export class CheckoutController {
  constructor(private readonly checkout: CheckoutService) {}

  @HttpCode(HttpStatus.OK)
  @Post('preview')
  preview(@CurrentUser() user: AuthUser, @Body() dto: CheckoutPreviewDto) {
    return this.checkout.preview(user.id, dto);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post()
  place(@CurrentUser() user: AuthUser, @Body() dto: CheckoutDto, @Req() req: Request) {
    return this.checkout.checkout(user, dto, req);
  }
}

@ApiTags('orders')
@Controller('orders')
export class OrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: OrderQueryDto) {
    return this.orders.customerList(user.id, query);
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.customerGet(user.id, id);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':id/address')
  changeAddress(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ChangeOrderAddressDto, @Req() req: Request) {
    return this.orders.customerChangeAddress(user, id, dto.addressId, req);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':id/cancel')
  cancel(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CancelOrderDto,
    @Req() req: Request,
  ) {
    return this.orders.customerCancel(user, id, dto, req);
  }
}

@ApiTags('vendor / orders')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/orders')
export class VendorOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Can('store.orders')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() query: VendorOrderQueryDto) {
    return this.orders.vendorList(vendor.id, query);
  }

  @Can('store.orders')
  @Get('stats')
  stats(@CurrentVendor() vendor: VendorContext) {
    return this.orders.vendorStats(vendor.id);
  }

  @Can('store.orders')
  @Get(':id')
  get(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.orders.vendorGet(vendor.id, id);
  }

  @Can('store.orders')
  @Patch(':id/status')
  updateStatus(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVendorOrderStatusDto,
    @Req() req: Request,
  ) {
    return this.orders.vendorUpdateStatus(vendor.id, user, id, dto, req);
  }
}

@ApiTags('admin / orders')
@Controller('admin')
export class AdminOrdersController {
  constructor(private readonly orders: OrdersService) {}

  @Roles(...STAFF_ROLES)
  @Can('orders.view')
  @Get('orders')
  list(@Query() query: AdminOrderQueryDto) {
    return this.orders.adminList(query);
  }

  // Declared before 'orders/:id' so "stats" is not parsed as an id.
  @Roles(...STAFF_ROLES)
  @Can('orders.view')
  @Get('orders/stats')
  stats() {
    return this.orders.adminStats();
  }

  @Roles(...STAFF_ROLES)
  @Can('orders.view')
  @Get('orders/:id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.adminGet(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('orders.manage')
  @Patch('orders/:id/risk')
  reviewRisk(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RiskReviewDto,
    @Req() req: Request,
  ) {
    return this.orders.reviewRisk(user, id, dto.decision, dto.note, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('orders.manage')
  @Patch('vendor-orders/:id/status')
  updateStatus(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateVendorOrderStatusDto,
    @Req() req: Request,
  ) {
    return this.orders.adminUpdateStatus(user, id, dto, req);
  }

  @Roles(...STAFF_ROLES)
  @HttpCode(HttpStatus.OK)
  @Can('refunds.manage')
  @Post('vendor-orders/:id/refund')
  retryRefund(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.adminRetryRefund(id);
  }
}

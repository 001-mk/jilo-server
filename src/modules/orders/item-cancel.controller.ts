import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req, UseGuards } from '@nestjs/common';
import { ApiProperty, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsInt, IsString, IsUUID, Length, Max, Min, ValidateNested } from 'class-validator';
import type { Request } from 'express';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { trim } from '../auth/dto/auth.dto.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { OrdersService } from './orders.service.js';

class CancelItemLineDto {
  @ApiProperty() @IsUUID() orderItemId: string;
  @ApiProperty({ minimum: 1 }) @IsInt() @Min(1) @Max(10_000) quantity: number;
}

export class CancelItemsDto {
  @ApiProperty({ type: [CancelItemLineDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CancelItemLineDto)
  items: CancelItemLineDto[];

  @ApiProperty({ description: 'Shown to the customer and the seller' }) @trim() @IsString() @Length(3, 300) reason: string;
}

/** Cancel some units of a package before it ships; the rest of the package still goes. */
@ApiTags('orders')
@Controller()
export class ItemCancellationController {
  constructor(private readonly orders: OrdersService) {}

  // Any signed-in shopper (sellers shop too); the service only finds the caller's own orders.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('orders/packages/:vendorOrderId/cancel-items')
  customer(@CurrentUser() user: AuthUser, @Param('vendorOrderId', ParseUUIDPipe) id: string, @Body() dto: CancelItemsDto, @Req() req: Request) {
    return this.orders.customerCancelItems(user, id, dto, req);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.orders')
  @HttpCode(HttpStatus.OK)
  @Post('vendor/orders/:id/cancel-items')
  vendor(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelItemsDto, @Req() req: Request) {
    return this.orders.vendorCancelItems(vendor.id, user, id, dto, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('orders.manage')
  @HttpCode(HttpStatus.OK)
  @Post('admin/vendor-orders/:id/cancel-items')
  admin(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelItemsDto, @Req() req: Request) {
    return this.orders.adminCancelItems(user, id, dto, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('orders.view', 'orders.manage')
  @Get('admin/vendor-orders/:id/item-cancellations')
  list(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.itemCancellations(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('refunds.manage', 'orders.manage')
  @HttpCode(HttpStatus.OK)
  @Post('admin/item-cancellations/:id/retry-refund')
  retry(@Param('id', ParseUUIDPipe) id: string) {
    return this.orders.retryItemCancellationRefund(id);
  }
}

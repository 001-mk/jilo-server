import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { CurrentUser, CurrentVendor, Public, Roles, SkipCsrf, Can } from '../../common/decorators.js';
import { Role, VendorStatus } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { EdgeCache } from '../infra/cache-control.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { Vendor } from '../vendors/vendor.entity.js';
import { ServiceabilityService } from './serviceability.service.js';
import { CreateShipmentDto, ServiceabilityQueryDto } from './shipping.dto.js';
import { ShippingService } from './shipping.service.js';

@ApiTags('shipping')
@Controller()
export class ShippingController {
  constructor(
    private readonly shipping: ShippingService,
    private readonly serviceability: ServiceabilityService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  /** Product page: "Delivers to 560001 in ~3 days, COD available". */
  @Public()
  @EdgeCache(600)
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Get('shipping/serviceability')
  async check(@Query() query: ServiceabilityQueryDto) {
    const vendor = await this.dataSource.getRepository(Vendor).findOne({
      where: { id: query.vendorId, status: VendorStatus.APPROVED },
      select: { id: true, address: true, localDeliveryEnabled: true, localPincodes: true },
    });
    if (!vendor) throw new NotFoundException('Store not found');
    // Local-only products (fresh food, ice) go with the seller's own riders, never a courier.
    if (query.delivery === 'local') {
      const serviceable = vendor.localDeliveryEnabled && vendor.localPincodes.includes(query.pincode);
      return {
        serviceable,
        codAvailable: serviceable,
        fastestDays: serviceable ? 1 : null,
        cheapestRate: null,
        checked: true,
        local: true,
      };
    }
    return this.serviceability.check(
      vendor.address.postalCode,
      query.pincode,
      query.weightGrams ?? 500,
      query.cod ?? false,
    );
  }

  @Get('orders/:id/tracking')
  track(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.shipping.trackOrder(user.id, id);
  }

  /** Shiprocket → Settings → API → Webhooks: URL + token (sent back as x-api-key). */
  @Public()
  @SkipCsrf()
  @SkipThrottle()
  @ApiExcludeEndpoint()
  @HttpCode(HttpStatus.OK)
  @Post('shipping/shiprocket/webhook')
  webhook(@Req() req: Request, @Body() body: Record<string, unknown>) {
    return this.shipping.handleWebhook(req.get('x-api-key'), body);
  }
}

@ApiTags('vendor / shipping')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/orders/:id/shipment')
export class VendorShippingController {
  constructor(private readonly shipping: ShippingService) {}

  @Can('store.orders')
  @Get()
  get(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.shipping.vendorShipment(vendor, id);
  }

  /** Books the courier, assigns an AWB, generates the label and schedules pickup. Safe to retry. */
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Can('store.orders')
  @Post()
  create(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: CreateShipmentDto,
    @Req() req: Request,
  ) {
    return this.shipping.createShipment(vendor, id, dto, req);
  }
}

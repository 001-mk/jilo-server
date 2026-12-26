import { AccessService } from '../access/access.service.js';
import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, CurrentVendor, Public, Roles, Can } from '../../common/decorators.js';
import { EdgeCache } from '../infra/cache-control.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { RequireMfa } from '../auth/guards/mfa.guard.js';
import { ApprovedVendorGuard } from './approved-vendor.guard.js';
import {
  AdminVendorQueryDto,
  ApplyVendorDto,
  BankAccountDto,
  CommissionDto,
  UpdateVendorDto,
  VendorDecisionDto,
  HolidayDto,
  LocalDeliveryDto,
} from './vendor.dto.js';
import { VendorsService } from './vendors.service.js';

@ApiTags('vendors')
@Controller()
export class VendorsController {
  constructor(
    private readonly vendors: VendorsService,
    private readonly access: AccessService,
  ) {}

  @Throttle({ default: { limit: 3, ttl: 60 * 60_000 } })
  @Post('vendors/apply')
  apply(@CurrentUser() user: AuthUser, @Body() dto: ApplyVendorDto, @Req() req: Request) {
    return this.vendors.apply(user, dto, req);
  }

  /** Application status for the logged-in user (works before approval). */
  @Get('vendors/me')
  async mine(@CurrentUser() user: AuthUser) {
    const store = await this.access.storeAccess(user.id);
    if (store && !store.isOwner) return { ...(await this.vendors.getById(store.vendorId)), teamRole: store.role };
    return this.vendors.getByOwner(user.id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Patch('vendor/store')
  update(@CurrentVendor() vendor: VendorContext, @Body() dto: UpdateVendorDto) {
    return this.vendors.update(vendor, dto);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Put('vendor/store/local-delivery')
  localDelivery(@CurrentVendor() vendor: VendorContext, @Body() dto: LocalDeliveryDto) {
    return this.vendors.setLocalDelivery(vendor, dto.enabled, dto.pincodes);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.settings')
  @Put('vendor/store/holiday')
  holiday(@CurrentVendor() vendor: VendorContext, @Body() dto: HolidayDto) {
    return this.vendors.setHoliday(vendor, dto.until, dto.message);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Throttle({ default: { limit: 5, ttl: 60 * 60_000 } })
  @RequireMfa()
  @Can('store.payouts')
  @Put('vendor/store/bank-account')
  setBankAccount(@CurrentVendor() vendor: VendorContext, @Body() dto: BankAccountDto, @Req() req: Request) {
    return this.vendors.setBankAccount(vendor, dto, req);
  }

  @Public()
  @EdgeCache(300)
  @Get('stores/:slug')
  store(@Param('slug') slug: string) {
    return this.vendors.publicGet(slug.slice(0, 100));
  }
}

@ApiTags('admin / vendors')
@Controller('admin/vendors')
export class AdminVendorsController {
  constructor(private readonly vendors: VendorsService) {}

  @Roles(...STAFF_ROLES)
  @Can('vendors.view')
  @Get()
  list(@Query() query: AdminVendorQueryDto) {
    return this.vendors.list(query);
  }

  // Declared before ':id' so "stats" is not parsed as an id.
  @Roles(...STAFF_ROLES)
  @Can('vendors.view')
  @Get('stats')
  stats() {
    return this.vendors.statusCounts();
  }

  @Roles(...STAFF_ROLES)
  @Can('vendors.view')
  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.vendors.get(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('vendors.view')
  @Get(':id/summary')
  summary(@Param('id', ParseUUIDPipe) id: string) {
    return this.vendors.summary(id);
  }

  @Roles(...STAFF_ROLES)
  @RequireMfa()
  @Can('vendors.payout_details')
  @Get(':id/payout-details')
  payoutDetails(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.vendors.revealPayoutDetails(id, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('vendors.manage')
  @Patch(':id/approve')
  approve(@CurrentUser() actor: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.vendors.approve(actor, id, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('vendors.manage')
  @Patch(':id/reject')
  reject(@Param('id', ParseUUIDPipe) id: string, @Body() dto: VendorDecisionDto, @Req() req: Request) {
    return this.vendors.reject(id, dto.reason, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('vendors.manage')
  @Patch(':id/suspend')
  suspend(@Param('id', ParseUUIDPipe) id: string, @Body() dto: VendorDecisionDto, @Req() req: Request) {
    return this.vendors.suspend(id, dto.reason, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('commission.manage')
  @Patch(':id/commission')
  commission(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CommissionDto, @Req() req: Request) {
    return this.vendors.setCommission(id, dto.commissionRate, req);
  }
}

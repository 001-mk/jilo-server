import { Controller, DefaultValuePipe, Get, ParseIntPipe, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentVendor, Roles, Can } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { DashboardService } from './dashboard.service.js';

const clampDays = (days: number) => Math.min(Math.max(days, 1), 365);

@ApiTags('dashboard')
@Controller()
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  @Roles(...STAFF_ROLES)
  @Can('dashboard.view')
  @Get('admin/dashboard')
  admin(@Query('days', new DefaultValuePipe(30), ParseIntPipe) days: number) {
    return this.dashboard.admin(clampDays(days));
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Get('vendor/dashboard')
  vendor(@CurrentVendor() vendor: VendorContext, @Query('days', new DefaultValuePipe(30), ParseIntPipe) days: number) {
    return this.dashboard.vendor(vendor.id, clampDays(days));
  }
}

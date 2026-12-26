import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, Length } from 'class-validator';
import type { Request } from 'express';
import { Can, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { RequireMfa } from '../auth/guards/mfa.guard.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { RouteService } from './route.service.js';

// Razorpay's documented values (Create Linked Account).
const BUSINESS_TYPES = [
  'proprietorship',
  'individual',
  'partnership',
  'llp',
  'private_limited',
  'public_limited',
  'trust',
  'society',
  'ngo',
  'other',
  'not_yet_registered',
] as const;
const SUBCATEGORIES = [
  'ecommerce_marketplace',
  'fashion_and_lifestyle',
  'grocery',
  'electronics_and_furniture',
  'books',
  'wholesale',
] as const;

class ConnectDto {
  @ApiProperty({ enum: BUSINESS_TYPES }) @IsIn(BUSINESS_TYPES) businessType: string;
  @ApiProperty({ description: 'Name exactly as on the PAN' }) @IsString() @Length(2, 120) stakeholderName: string;
  @ApiProperty({ enum: SUBCATEGORIES }) @IsIn(SUBCATEGORIES) subcategory: string;
}
class TransferQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(['created', 'pending', 'processed', 'failed', 'reversed', 'partially_reversed'])
  status?: string;
}

@ApiTags('admin / route')
@Roles(...STAFF_ROLES)
@Controller('admin')
export class AdminRouteController {
  constructor(private readonly route: RouteService) {}

  @Can('vendors.view')
  @Get('vendors/:id/route')
  status(@Param('id', ParseUUIDPipe) id: string) {
    return this.route.vendorRoute(id);
  }

  /** Creates the seller's Razorpay linked account from their PAN and bank details on file. */
  @Can('vendors.payout_details')
  @RequireMfa()
  @Post('vendors/:id/route')
  connect(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ConnectDto, @Req() req: Request) {
    return this.route.onboard(id, dto, req);
  }

  @Can('vendors.manage', 'vendors.payout_details')
  @Post('vendors/:id/route/refresh')
  refresh(@Param('id', ParseUUIDPipe) id: string) {
    return this.route.refresh(id);
  }

  @Can('finance.view')
  @Get('finance/route/transfers')
  transfers(@Query() q: TransferQueryDto) {
    return this.route.list(q);
  }

  /** Reconciliation: compare one transfer with Razorpay. */
  @Can('finance.view')
  @Post('finance/route/transfers/:id/sync')
  sync(@Param('id', ParseUUIDPipe) id: string) {
    return this.route.sync(id);
  }

  @Can('finance.view')
  @Get('finance/route/recoveries')
  recoveries() {
    return this.route.recoveries();
  }
}

@ApiTags('vendor / route')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Can('store.finance')
@Controller('vendor/route')
export class VendorRouteController {
  constructor(private readonly route: RouteService) {}

  @Get()
  summary(@CurrentVendor() vendor: VendorContext) {
    return this.route.vendorSummary(vendor.id);
  }

  @Get('transfers')
  transfers(@CurrentVendor() vendor: VendorContext, @Query() q: PaginationQueryDto) {
    return this.route.list({
      ...q,
      skip: q.skip,
      limit: q.limit,
      page: q.page,
      vendorId: vendor.id,
    } as TransferQueryDto);
  }
}

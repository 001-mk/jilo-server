import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, CurrentVendor, Roles, Can } from '../../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../../common/enums.js';
import type { AuthUser, VendorContext } from '../../../common/types.js';
import { ApprovedVendorGuard } from '../../vendors/approved-vendor.guard.js';
import {
  CreateReturnDto,
  DecideReturnDto,
  EscalateReturnDto,
  AdjustmentQueryDto,
  CourierClaimDto,
  MarkReturnRefundedDto,
  ReturnPickupDto,
  ReturnQueryDto,
  ReturnReportQueryDto,
  ReturnResponsibilityDto,
} from './returns.dto.js';
import { ReturnsService } from './returns.service.js';

const uuid = new ParseUUIDPipe();

@ApiTags('returns')
@Controller()
export class CustomerReturnsController {
  constructor(private readonly returns: ReturnsService) {}

  @Get('orders/:orderId/returns/eligibility')
  eligibility(@CurrentUser() user: AuthUser, @Param('orderId', uuid) orderId: string) {
    return this.returns.eligibility(user.id, orderId);
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Post('orders/:orderId/returns')
  create(@CurrentUser() user: AuthUser, @Param('orderId', uuid) orderId: string, @Body() dto: CreateReturnDto) {
    return this.returns.create(user, orderId, dto);
  }

  @Get('returns')
  mine(@CurrentUser() user: AuthUser, @Query() query: ReturnQueryDto) {
    return this.returns.listMine(user.id, query);
  }

  @Post('returns/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.returns.cancel(user.id, id);
  }

  @Post('returns/:id/escalate')
  escalate(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: EscalateReturnDto) {
    return this.returns.escalate(user.id, id, dto.note);
  }
}

@ApiTags('vendor / returns')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/returns')
export class VendorReturnsController {
  constructor(private readonly returns: ReturnsService) {}

  @Can('store.returns')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() query: ReturnQueryDto) {
    return this.returns.vendorList(vendor.id, query);
  }

  @Can('store.returns')
  @Get('stats')
  stats(@CurrentVendor() vendor: VendorContext) {
    return this.returns.stats(vendor.id);
  }

  @Can('store.returns')
  @Patch(':id')
  decide(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: DecideReturnDto,
  ) {
    return this.returns.decide('vendor', id, dto, user, vendor.id);
  }
  @Can('store.returns')
  @Patch(':id/pickup')
  pickup(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Body() dto: ReturnPickupDto) {
    return this.returns.setPickup(id, dto, vendor.id);
  }

  @Can('store.returns')
  @Get('adjustments/list')
  adjustments(@CurrentVendor() vendor: VendorContext, @Query() q: AdjustmentQueryDto) {
    return this.returns.adjustments(vendor.id, q.condition);
  }
}

@ApiTags('admin / returns')
@Controller('admin/returns')
export class AdminReturnsController {
  constructor(private readonly returns: ReturnsService) {}

  @Roles(...STAFF_ROLES)
  @Can('returns.view')
  @Get()
  list(@Query() query: ReturnQueryDto) {
    return this.returns.adminList(query);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.view')
  @Get('stats')
  stats() {
    return this.returns.stats();
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.view')
  @Get('report')
  report(@Query() q: ReturnReportQueryDto) {
    const to = q.to ? new Date(q.to) : new Date();
    const from = q.from ? new Date(q.from) : new Date(to.getTime() - 30 * 86_400_000);
    return this.returns.report(from, to);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.view')
  @Get('adjustments')
  adjustments(@Query() q: AdjustmentQueryDto) {
    return this.returns.adjustments(q.vendorId, q.condition);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.refund')
  @Get('claims')
  claims(@Query('status') status?: string) {
    return this.returns.claims(status);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.refund')
  @Patch('claims/:claimId')
  updateClaim(@CurrentUser() user: AuthUser, @Param('claimId', uuid) id: string, @Body() dto: CourierClaimDto) {
    return this.returns.updateClaim(id, dto, user);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.view')
  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.returns.get(id);
  }

  // Support staff may approve/reject (customer care); money actions stay with admins.
  @Roles(...STAFF_ROLES)
  @Can('returns.decide')
  @Patch(':id')
  decide(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: DecideReturnDto) {
    return this.returns.decide('admin', id, dto, user);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.refund')
  @Post(':id/refunded')
  refunded(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: MarkReturnRefundedDto) {
    return this.returns.markRefunded(id, dto.reference, user);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.refund')
  @Post(':id/retry-refund')
  retry(@Param('id', uuid) id: string) {
    return this.returns.retryRefund(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.decide')
  @Patch(':id/responsibility')
  responsibility(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: ReturnResponsibilityDto) {
    return this.returns.setResponsibility(id, dto, user);
  }

  @Roles(...STAFF_ROLES)
  @Can('returns.decide')
  @Patch(':id/pickup')
  pickup(@Param('id', uuid) id: string, @Body() dto: ReturnPickupDto) {
    return this.returns.setPickup(id, dto);
  }
}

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
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, CurrentVendor, Public, Roles, SkipCsrf, Can } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { RequireMfa } from '../auth/guards/mfa.guard.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import {
  AdjustmentDto,
  BalanceQueryDto,
  TrendQueryDto,
  AdminCreatePayoutDto,
  LedgerQueryDto,
  MarkPayoutPaidDto,
  PayoutQueryDto,
  PeriodQueryDto,
  RequestPayoutDto,
} from './finance.dto.js';
import { FinanceService } from './finance.service.js';
import { LedgerService } from './ledger.service.js';
import { PayoutsService } from './payouts.service.js';

@ApiTags('admin / finance')
@Roles(...STAFF_ROLES)
@RequireMfa()
@Controller('admin/finance')
export class AdminFinanceController {
  constructor(
    private readonly finance: FinanceService,
    private readonly ledger: LedgerService,
    private readonly payouts: PayoutsService,
  ) {}

  @Can('finance.view')
  @Get('summary')
  summary(@Query() query: PeriodQueryDto) {
    return this.finance.summary(query.from, query.to);
  }

  /** TCS / TDS withheld per seller for the period (for GSTR-8 and the TDS return). */
  @Can('tax.view')
  @Get('withholding')
  withholding(@Query() query: PeriodQueryDto) {
    return this.finance.withholding(query.from, query.to);
  }

  @Can('finance.view')
  @Get('trend')
  trend(@Query() query: TrendQueryDto) {
    return this.finance.trend(query.days);
  }

  @Can('finance.view')
  @Get('balances')
  balances(@Query() query: BalanceQueryDto) {
    return this.finance.balances(query);
  }

  @Can('finance.view')
  @Get('ledger')
  ledgerEntries(@Query() query: LedgerQueryDto) {
    return this.ledger.entries(query, query.vendorId);
  }

  @Can('finance.view')
  @Get('vendors/:vendorId/balance')
  balance(@Param('vendorId', ParseUUIDPipe) vendorId: string) {
    return this.ledger.balance(vendorId);
  }

  @Can('adjustments.manage')
  @Post('adjustments')
  adjust(@CurrentUser() user: AuthUser, @Body() dto: AdjustmentDto, @Req() req: Request) {
    return this.finance.adjust(user, dto.vendorId, dto.amount, dto.note, req);
  }

  @Can('finance.view')
  @Get('payouts')
  listPayouts(@Query() query: PayoutQueryDto) {
    return this.payouts.list(query, query.vendorId);
  }

  @Can('finance.view')
  @Get('payouts/:id')
  getPayout(@Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.get(id);
  }

  @Can('payouts.manage')
  @Post('payouts')
  createPayout(@CurrentUser() user: AuthUser, @Body() dto: AdminCreatePayoutDto, @Req() req: Request) {
    return this.payouts.create(dto.vendorId, user, dto.amount, dto.note, req);
  }

  @HttpCode(HttpStatus.OK)
  @Can('payouts.manage')
  @Post('payouts/:id/approve')
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.payouts.approve(id, user, req);
  }

  @Can('payouts.manage')
  @Patch('payouts/:id/paid')
  markPaid(@Param('id', ParseUUIDPipe) id: string, @Body() dto: MarkPayoutPaidDto, @Req() req: Request) {
    return this.payouts.markPaid(id, dto.reference, req);
  }

  @HttpCode(HttpStatus.OK)
  @Can('payouts.manage')
  @Post('payouts/:id/cancel')
  cancel(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.payouts.cancel(id, user, req);
  }
}

@ApiTags('vendor / finance')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor')
export class VendorFinanceController {
  constructor(
    private readonly ledger: LedgerService,
    private readonly payouts: PayoutsService,
    private readonly finance: FinanceService,
  ) {}

  /** Tax the marketplace withheld from this seller in a period (claimable as credit in their returns). */
  @Can('store.finance')
  @Get('withholding')
  withholding(@CurrentVendor() vendor: VendorContext, @Query() query: PeriodQueryDto) {
    return this.finance.withholding(query.from, query.to, vendor.id);
  }

  @Can('store.finance')
  @Get('balance')
  async balance(@CurrentVendor() vendor: VendorContext) {
    const [balance, openPayout] = await Promise.all([this.ledger.balance(vendor.id), this.payouts.hasOpen(vendor.id)]);
    return { ...balance, payoutMinAmount: this.payouts.minimum, openPayout };
  }

  @Can('store.finance')
  @Get('ledger')
  entries(@CurrentVendor() vendor: VendorContext, @Query() query: LedgerQueryDto) {
    return this.ledger.entries(query, vendor.id);
  }

  @Can('store.finance')
  @Get('payouts')
  list(@CurrentVendor() vendor: VendorContext, @Query() query: PayoutQueryDto) {
    return this.payouts.list(query, vendor.id);
  }

  @Can('store.finance')
  @Get('payouts/:id')
  get(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.payouts.get(id, vendor.id);
  }

  /** Withdraw the available balance (or part of it) to the registered bank account. */
  @RequireMfa()
  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Can('store.payouts')
  @Post('payouts')
  request(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Body() dto: RequestPayoutDto,
    @Req() req: Request,
  ) {
    return this.payouts.create(vendor.id, user, dto.amount, dto.note, req);
  }
}

@ApiTags('webhooks')
@Controller('payouts')
export class PayoutWebhookController {
  constructor(private readonly payouts: PayoutsService) {}

  /** RazorpayX Dashboard → Webhooks: events payout.processed, payout.failed, payout.reversed, payout.rejected. */
  @Public()
  @SkipCsrf()
  @SkipThrottle()
  @ApiExcludeEndpoint()
  @HttpCode(HttpStatus.OK)
  @Post('razorpayx/webhook')
  webhook(@Req() req: Request) {
    return this.payouts.handleRazorpayXWebhook(
      req.rawBody,
      req.get('x-razorpay-signature'),
      req.get('x-razorpay-event-id'),
    );
  }
}

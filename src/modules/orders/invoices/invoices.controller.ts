import {
  BadRequestException,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiProduces, ApiTags } from '@nestjs/swagger';
import { CurrentUser, CurrentVendor, Roles, Can } from '../../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../../common/enums.js';
import type { AuthUser, VendorContext } from '../../../common/types.js';
import { ApprovedVendorGuard } from '../../vendors/approved-vendor.guard.js';
import { InvoicesService } from './invoices.service.js';

const uuid = new ParseUUIDPipe();
// Inline styles only, plus the single print button (allowed by its hash).
const DOC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'unsafe-hashes' 'sha256-MguIPR6qNR8D3B+eAlK+bIRTZe8t3wkOY4B/56Me9FU='; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Printable documents: open in a new tab; the browser prints or saves them as PDF. */
function HtmlDocument(): MethodDecorator {
  return (target, key, descriptor) => {
    Header('Content-Type', 'text/html; charset=utf-8')(target, key, descriptor);
    Header('Content-Security-Policy', DOC_CSP)(target, key, descriptor);
    Header('Cache-Control', 'private, no-store')(target, key, descriptor);
    ApiProduces('text/html')(target, key, descriptor);
  };
}

/** ?from=2026-11-01&to=2026-12-01 (to is exclusive); defaults to the current month. */
function period(from?: string, to?: string) {
  const now = new Date();
  const start = from ? new Date(from) : new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const end = to ? new Date(to) : new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end <= start)
    throw new BadRequestException('Invalid period');
  if (end.getTime() - start.getTime() > 370 * 24 * 60 * 60 * 1000)
    throw new BadRequestException('Period can be at most a year');
  return { from: start, to: end };
}

@ApiTags('invoices')
@Controller()
export class CustomerInvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @HtmlDocument()
  @Get('orders/packages/:vendorOrderId/invoice')
  invoice(@CurrentUser() user: AuthUser, @Param('vendorOrderId', uuid) id: string) {
    return this.invoices.invoiceHtml(id, { as: 'customer', userId: user.id });
  }

  @HtmlDocument()
  @Get('returns/:id/credit-note')
  creditNote(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.invoices.creditNoteHtml(id, { as: 'customer', userId: user.id });
  }
}

@ApiTags('vendor / invoices')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor')
export class VendorInvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @HtmlDocument()
  @Can('store.orders')
  @Get('orders/:id/invoice')
  invoice(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string) {
    return this.invoices.invoiceHtml(id, { as: 'vendor', vendorId: vendor.id });
  }

  @HtmlDocument()
  @Can('store.returns')
  @Get('returns/:id/credit-note')
  creditNote(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string) {
    return this.invoices.creditNoteHtml(id, { as: 'vendor', vendorId: vendor.id });
  }

  /** The seller's invoices and credit notes for a period (for their GSTR-1). */
  @Can('store.finance')
  @Get('gst/register')
  register(@CurrentVendor() vendor: VendorContext, @Query('from') from?: string, @Query('to') to?: string) {
    return this.invoices.register({ ...period(from, to), vendorId: vendor.id });
  }
}

@ApiTags('admin / invoices')
@Controller('admin')
export class AdminInvoicesController {
  constructor(private readonly invoices: InvoicesService) {}

  @Roles(...STAFF_ROLES)
  @HtmlDocument()
  @Can('orders.view')
  @Get('vendor-orders/:id/invoice')
  invoice(@Param('id', uuid) id: string) {
    return this.invoices.invoiceHtml(id, { as: 'admin' });
  }

  @Roles(...STAFF_ROLES)
  @HtmlDocument()
  @Can('returns.view')
  @Get('returns/:id/credit-note')
  creditNote(@Param('id', uuid) id: string) {
    return this.invoices.creditNoteHtml(id, { as: 'admin' });
  }

  @Roles(...STAFF_ROLES)
  @Can('tax.view')
  @Get('gst/register')
  register(@Query('from') from?: string, @Query('to') to?: string, @Query('vendorId') vendorId?: string) {
    return this.invoices.register({ ...period(from, to), vendorId: vendorId || undefined });
  }

  /** Backfill invoices for packages that shipped before invoicing existed. */
  @Roles(...STAFF_ROLES)
  @Can('tax.manage')
  @Post('gst/issue-missing')
  async issueMissing() {
    return { issued: await this.invoices.issueMissing() };
  }
}

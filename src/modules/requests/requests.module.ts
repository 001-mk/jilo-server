import { Controller, Get, Injectable, Module } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Can, Roles } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { FinanceModule } from '../finance/finance.module.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { VendorsModule } from '../vendors/vendors.module.js';
import {
  AdminSupportController,
  CustomerSupportController,
  SupportTicketsService,
  VendorSupportController,
} from './support-tickets.js';
import {
  AdminVendorRequestsController,
  VendorRequestsController,
  VendorRequestsService,
  VendorTaxRatesController,
} from './vendor-requests.js';

/** Everything waiting on staff across the marketplace, in one place. */
@Injectable()
export class RequestCenterService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly requests: VendorRequestsService,
    private readonly tickets: SupportTicketsService,
  ) {}

  private async count(sql: string): Promise<number> {
    try {
      const [r] = (await this.dataSource.query(sql)) as { n: number }[];
      return r?.n ?? 0;
    } catch {
      return 0;
    }
  }

  async overview() {
    const [vendorRequests, support] = await Promise.all([this.requests.counts(), this.tickets.counts()]);
    const c = (sql: string) => this.count(sql);
    const [
      applications,
      kyc,
      catalog,
      productsPending,
      returnsRequested,
      returnsResponsibility,
      payoutApprovals,
      chargebacks,
      productReports,
      notAccepted,
      riskHolds,
      lateDispatch,
      integrationFailures,
    ] = await Promise.all([
      c(`SELECT COUNT(*)::int AS n FROM vendors WHERE status = 'pending'`),
      c(`SELECT COUNT(*)::int AS n FROM vendors WHERE "kycStatus" = 'pending'`),
      c(`SELECT COUNT(*)::int AS n FROM catalog_requests WHERE status IN ('pending', 'under_review')`),
      c(`SELECT COUNT(*)::int AS n FROM products WHERE status = 'pending_review'`),
      c(
        `SELECT COUNT(*)::int AS n FROM return_requests WHERE status = 'requested' AND "createdAt" < now() - interval '48 hours'`,
      ),
      c(`SELECT COUNT(*)::int AS n FROM return_requests WHERE status = 'received' AND responsibility = 'pending'`),
      c(`SELECT COUNT(*)::int AS n FROM payouts WHERE "approvalStatus" = 'pending'`),
      c(`SELECT COUNT(*)::int AS n FROM payment_disputes WHERE status IN ('open', 'under_review')`),
      c(`SELECT COUNT(*)::int AS n FROM product_reports WHERE status = 'open'`),
      c(
        `SELECT COUNT(*)::int AS n FROM vendor_orders WHERE status = 'pending' AND "acceptanceEscalatedAt" IS NOT NULL`,
      ),
      c(
        `SELECT COUNT(*)::int AS n FROM orders WHERE "riskScore" >= 70 AND "riskReviewedAt" IS NULL AND status <> 'cancelled'`,
      ),
      c(
        `SELECT COUNT(*)::int AS n FROM vendor_orders WHERE "dispatchLateAt" IS NOT NULL AND status IN ('confirmed', 'processing')`,
      ),
      c(`SELECT COUNT(*)::int AS n FROM integration_failures WHERE "createdAt" > now() - interval '24 hours'`),
    ]);
    const item = (
      key: string,
      label: string,
      n: number,
      link: string,
      perm: string[],
      tone: 'info' | 'warn' | 'danger' = 'info',
    ) => ({
      key,
      label,
      count: n,
      link,
      perm,
      tone,
    });
    return {
      groups: [
        {
          title: 'Sellers',
          items: [
            item('applications', 'Seller applications', applications, '/vendors?status=pending', ['vendors.view']),
            item('kyc', 'KYC to verify', kyc, '/vendors?kyc=pending', ['vendors.kyc']),
            item(
              'account',
              'Profile changes, appeals, closures',
              vendorRequests.account,
              '/request-center/requests?group=account',
              ['requests.manage', 'vendors.view'],
            ),
            item(
              'needsInfo',
              'Waiting on the seller',
              vendorRequests.needsInfo,
              '/request-center/requests?status=needs_info',
              ['requests.manage', 'vendors.view'],
            ),
          ],
        },
        {
          title: 'Catalog',
          items: [
            item('catalog', 'Category & brand requests', catalog, '/catalog/requests', [
              'products.view',
              'categories.manage',
            ]),
            item(
              'catalogOther',
              'GST rates, attribute values, category moves',
              vendorRequests.catalog,
              '/request-center/requests?group=catalog',
              ['requests.manage', 'vendors.view'],
            ),
            item('products', 'Listings to approve', productsPending, '/product/all_product?status=pending_review', [
              'products.view',
            ]),
            item(
              'reports',
              'Reported listings',
              productReports,
              '/moderation',
              ['products.moderate', 'content.moderate'],
              'warn',
            ),
          ],
        },
        {
          title: 'Orders & returns',
          items: [
            item(
              'notAccepted',
              'Orders not accepted by the seller',
              notAccepted,
              '/orders?attention=stale',
              ['orders.view'],
              'warn',
            ),
            item('lateDispatch', 'Late dispatch', lateDispatch, '/orders?attention=late', ['orders.view'], 'warn'),
            item('riskHolds', 'COD orders on risk hold', riskHolds, '/orders?attention=risk', ['orders.view'], 'warn'),
            item('returns', 'Returns waiting on the seller (48 h+)', returnsRequested, '/returns?status=requested', [
              'returns.view',
            ]),
            item(
              'responsibility',
              'Returns: decide who pays',
              returnsResponsibility,
              '/returns?responsibility=pending',
              ['returns.decide'],
            ),
          ],
        },
        {
          title: 'Money',
          items: [
            item(
              'finance',
              'Commission, early payout, settlement disputes',
              vendorRequests.finance,
              '/request-center/requests?group=finance',
              ['requests.manage', 'vendors.view'],
            ),
            item('payouts', 'Payouts awaiting approval', payoutApprovals, '/finance?tab=payouts', ['payouts.manage']),
            item(
              'chargebacks',
              'Open chargebacks',
              chargebacks,
              '/transactions?tab=disputes',
              ['payments.view'],
              'danger',
            ),
            item(
              'integrations',
              'Integration failures (24 h)',
              integrationFailures,
              '/system',
              ['platform.view'],
              'danger',
            ),
          ],
        },
        {
          title: 'Support',
          items: [
            item('tickets', 'Open tickets', support.open, '/support?status=active', ['support.manage']),
            item('unassigned', 'Unassigned', support.unassigned, '/support?assigned=none', ['support.manage']),
            item('urgent', 'High priority', support.urgent, '/support?priority=high', ['support.manage'], 'warn'),
            item('overdue', 'No reply in 24 h', support.overdue, '/support?status=open', ['support.manage'], 'danger'),
            item('other', 'Other seller requests', vendorRequests.other, '/request-center/requests?group=other', [
              'requests.manage',
              'vendors.view',
            ]),
          ],
        },
      ],
    };
  }
}

@ApiTags('admin / request center')
@Roles(...STAFF_ROLES)
@Controller('admin/request-center')
export class RequestCenterController {
  constructor(private readonly center: RequestCenterService) {}

  @Can('dashboard.view')
  @Get()
  overview() {
    return this.center.overview();
  }
}

@Module({
  imports: [CatalogModule, FinanceModule, VendorsModule],
  controllers: [
    VendorRequestsController,
    VendorTaxRatesController,
    AdminVendorRequestsController,
    CustomerSupportController,
    VendorSupportController,
    AdminSupportController,
    RequestCenterController,
  ],
  providers: [VendorRequestsService, SupportTicketsService, RequestCenterService, ApprovedVendorGuard],
})
export class RequestsModule {}

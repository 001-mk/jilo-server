import { Global, Module } from '@nestjs/common';
import { BackupJob } from './backup.job.js';
import { AdminDeliveryController, DeliveryService, VendorDeliveryController } from './delivery.js';
import { AdminExportsController, ExportsService, VendorExportsController } from './exports.js';
import { AdminInventoryController, InventoryService, VendorInventoryController } from './inventory.js';
import { AdminKycController, KycService, VendorKycController } from './kyc.js';
import { AdminSiteController, PublicSiteController, SiteService } from './site.js';
import { AdminTransactionsController, SystemService, TransactionsService } from './transactions.js';

/**
 * Marketplace operations: seller KYC, inventory and stock movements, local delivery, payments / COD /
 * webhooks, CSV reports, system health, and site settings (maintenance, pages, newsletter, featured stores).
 * Global so checkout can ask SiteService whether the shop is in maintenance.
 */
@Global()
@Module({
  controllers: [
    VendorKycController,
    AdminKycController,
    AdminInventoryController,
    VendorInventoryController,
    AdminDeliveryController,
    VendorDeliveryController,
    AdminTransactionsController,
    AdminExportsController,
    VendorExportsController,
    PublicSiteController,
    AdminSiteController,
  ],
  providers: [
    KycService,
    InventoryService,
    DeliveryService,
    TransactionsService,
    SystemService,
    ExportsService,
    SiteService,
    BackupJob,
  ],
  exports: [SiteService],
})
export class OperationsModule {}

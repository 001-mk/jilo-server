import { Global, Module } from '@nestjs/common';
import { FinanceModule } from '../finance/finance.module.js';
import { ComplianceController, ComplianceService } from './compliance.js';
import { DisputesController, DisputesService } from './disputes.js';
import { IntegrationMonitor } from './integration-monitor.js';

/**
 * Trust & safety: chargebacks, integration failure log, seller agreements, product reports,
 * price history, expiry and late-dispatch jobs. Global so payments can hand dispute webhooks over.
 */
@Global()
@Module({
  imports: [FinanceModule],
  controllers: [DisputesController, ComplianceController],
  providers: [DisputesService, ComplianceService, IntegrationMonitor],
  exports: [DisputesService, IntegrationMonitor, ComplianceService],
})
export class TrustModule {}

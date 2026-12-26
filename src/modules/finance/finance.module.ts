import { Global, Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Vendor } from '../vendors/vendor.entity.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { AdminFinanceController, PayoutWebhookController, VendorFinanceController } from './finance.controller.js';
import { ExpensesController, ExpensesService } from './expenses.js';
import { FinanceService } from './finance.service.js';
import { LedgerEntry } from './ledger-entry.entity.js';
import { LedgerService } from './ledger.service.js';
import { Payout } from './payout.entity.js';
import { PayoutsService } from './payouts.service.js';
import { RazorpayXService } from './razorpayx.service.js';

/** Global so order processing can post ledger entries without import cycles. */
@Global()
@Module({
  imports: [TypeOrmModule.forFeature([LedgerEntry, Payout, Vendor])],
  controllers: [ExpensesController, AdminFinanceController, VendorFinanceController, PayoutWebhookController],
  providers: [ExpensesService, LedgerService, PayoutsService, RazorpayXService, FinanceService, ApprovedVendorGuard],
  exports: [LedgerService, PayoutsService],
})
export class FinanceModule {}

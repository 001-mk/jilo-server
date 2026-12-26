import { MigrationInterface, QueryRunner } from 'typeorm';

/** Razorpay Route: linked accounts on sellers, held transfers per seller package, reversals, ledger types. */
export class RazorpayRoute1791750000000 implements MigrationInterface {
  name = 'RazorpayRoute1791750000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "vendors" ADD COLUMN "routeAccountId" character varying(40)`);
    await q.query(`ALTER TABLE "vendors" ADD COLUMN "routeProductId" character varying(40)`);
    await q.query(`ALTER TABLE "vendors" ADD COLUMN "routeStatus" character varying(30) NOT NULL DEFAULT 'none'`);
    await q.query(`ALTER TABLE "vendors" ADD COLUMN "routeStatusReason" character varying(500)`);
    await q.query(`ALTER TABLE "vendors" ADD COLUMN "routeUpdatedAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_vendors_route_account" ON "vendors" ("routeAccountId") WHERE "routeAccountId" IS NOT NULL`,
    );
    await q.query(`CREATE INDEX "IDX_vendors_route_product" ON "vendors" ("routeProductId")`);

    await q.query(`CREATE TABLE "vendor_transfers" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorOrderId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "providerPaymentId" character varying(40) NOT NULL,
      "providerTransferId" character varying(40) NOT NULL,
      "amount" bigint NOT NULL,
      "amountReversed" bigint NOT NULL DEFAULT 0,
      "recoveryDeducted" bigint NOT NULL DEFAULT 0,
      "status" character varying(20) NOT NULL,
      "settlementStatus" character varying(20),
      "onHoldUntil" TIMESTAMP WITH TIME ZONE,
      "error" character varying(500),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_transfers" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_vendor_transfers_package" UNIQUE ("vendorOrderId"),
      CONSTRAINT "UQ_vendor_transfers_provider" UNIQUE ("providerTransferId"),
      CONSTRAINT "CHK_vendor_transfers_amounts" CHECK ("amount" > 0 AND "amountReversed" >= 0 AND "amountReversed" <= "amount"),
      CONSTRAINT "FK_vendor_transfers_order" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE RESTRICT,
      CONSTRAINT "FK_vendor_transfers_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT
    )`);
    await q.query(`CREATE INDEX "IDX_vendor_transfers_vendor" ON "vendor_transfers" ("vendorId", "createdAt")`);

    await q.query(`CREATE TABLE "transfer_reversals" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "transferId" uuid NOT NULL,
      "providerReversalId" character varying(40) NOT NULL,
      "amount" bigint NOT NULL,
      "reason" character varying(20) NOT NULL,
      "returnRequestId" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_transfer_reversals" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_transfer_reversals_provider" UNIQUE ("providerReversalId"),
      CONSTRAINT "FK_transfer_reversals_transfer" FOREIGN KEY ("transferId") REFERENCES "vendor_transfers"("id") ON DELETE CASCADE
    )`);

    for (const value of ['route_transfer', 'route_reversal', 'route_recovery']) {
      await q.query(`ALTER TYPE "public"."vendor_ledger_entries_type_enum" ADD VALUE IF NOT EXISTS '${value}'`);
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    // Postgres can't drop enum values; Route ledger rows are removed so balances stay consistent.
    await q.query(
      `DELETE FROM "vendor_ledger_entries" WHERE "type"::text IN ('route_transfer', 'route_reversal', 'route_recovery')`,
    );
    await q.query(`DROP TABLE IF EXISTS "transfer_reversals"`);
    await q.query(`DROP TABLE IF EXISTS "vendor_transfers"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_vendors_route_product"`);
    await q.query(`DROP INDEX IF EXISTS "public"."UQ_vendors_route_account"`);
    for (const c of ['routeUpdatedAt', 'routeStatusReason', 'routeStatus', 'routeProductId', 'routeAccountId']) {
      await q.query(`ALTER TABLE "vendors" DROP COLUMN IF EXISTS "${c}"`);
    }
  }
}

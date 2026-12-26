import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Returns management: who is responsible, refund or replacement, inspection, reverse pickup,
 * seller compensation/penalties, courier claims, stock adjustments and category return policies (hours).
 */
export class ReturnsManagement1791760000000 implements MigrationInterface {
  name = 'ReturnsManagement1791760000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const value of ['defective', 'expired', 'missing_item']) {
      await q.query(`ALTER TYPE "public"."return_requests_reason_enum" ADD VALUE IF NOT EXISTS '${value}'`);
    }
    for (const value of ['compensation', 'penalty']) {
      await q.query(`ALTER TYPE "public"."vendor_ledger_entries_type_enum" ADD VALUE IF NOT EXISTS '${value}'`);
    }

    await q.query(`ALTER TABLE "return_requests"
      ADD COLUMN "resolution" character varying(12) NOT NULL DEFAULT 'refund',
      ADD COLUMN "responsibility" character varying(16) NOT NULL DEFAULT 'pending',
      ADD COLUMN "grossAmount" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "customerDeduction" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "vendorPenalty" bigint NOT NULL DEFAULT 0,
      ADD COLUMN "inspectionCondition" character varying(12),
      ADD COLUMN "inspectionNote" character varying(500),
      ADD COLUMN "replacementVendorOrderId" uuid,
      ADD COLUMN "pickupRequired" boolean NOT NULL DEFAULT true,
      ADD COLUMN "pickupStatus" character varying(12) NOT NULL DEFAULT 'pending',
      ADD COLUMN "pickupCarrier" character varying(60),
      ADD COLUMN "pickupAwb" character varying(60)`);
    await q.query(
      `CREATE INDEX "IDX_return_requests_responsibility" ON "return_requests" ("responsibility", "status")`,
    );
    // Existing returns: the old flow always charged the seller, so finished ones stay "vendor";
    // open ones get the same suggestion new requests get.
    await q.query(`UPDATE "return_requests" SET
      "grossAmount" = "refundAmount",
      "responsibility" = CASE
        WHEN status IN ('received', 'cancelled') THEN 'vendor'
        WHEN status = 'rejected' THEN 'customer'
        WHEN reason::text IN ('wrong_item', 'not_as_described', 'quality') THEN 'vendor'
        WHEN reason::text IN ('size_fit', 'no_longer_needed') THEN 'customer_policy'
        ELSE 'pending' END,
      "pickupStatus" = CASE WHEN status = 'received' THEN 'delivered' ELSE 'pending' END,
      "inspectionCondition" = CASE WHEN status = 'received' THEN (CASE WHEN restocked THEN 'good' ELSE 'damaged' END) END`);

    await q.query(`ALTER TABLE "vendor_orders" ADD COLUMN "replacementForReturnId" uuid`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_vendor_orders_replacement" ON "vendor_orders" ("replacementForReturnId") WHERE "replacementForReturnId" IS NOT NULL`,
    );

    await q.query(`ALTER TABLE "categories"
      ADD COLUMN "returnWindowHours" integer,
      ADD COLUMN "returnReasons" text array,
      ADD COLUMN "allowReplacement" boolean`);

    await q.query(`CREATE TABLE "courier_claims" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "returnRequestId" uuid NOT NULL,
      "vendorOrderId" uuid NOT NULL,
      "carrier" character varying(60),
      "awb" character varying(60),
      "amountClaimed" bigint NOT NULL DEFAULT 0,
      "amountRecovered" bigint NOT NULL DEFAULT 0,
      "status" character varying(12) NOT NULL DEFAULT 'open',
      "note" character varying(500),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_courier_claims" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_courier_claims_return" UNIQUE ("returnRequestId"),
      CONSTRAINT "FK_courier_claims_return" FOREIGN KEY ("returnRequestId") REFERENCES "return_requests"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_courier_claims_status" ON "courier_claims" ("status", "createdAt")`);

    await q.query(`CREATE TABLE "inventory_adjustments" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "variantId" uuid NOT NULL,
      "productId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "quantity" integer NOT NULL,
      "condition" character varying(12) NOT NULL,
      "returnRequestId" uuid,
      "note" character varying(500),
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_inventory_adjustments" PRIMARY KEY ("id"),
      CONSTRAINT "FK_inventory_adjustments_return" FOREIGN KEY ("returnRequestId") REFERENCES "return_requests"("id") ON DELETE SET NULL
    )`);
    await q.query(
      `CREATE INDEX "IDX_inventory_adjustments_vendor" ON "inventory_adjustments" ("vendorId", "createdAt")`,
    );
    await q.query(
      `CREATE INDEX "IDX_inventory_adjustments_condition" ON "inventory_adjustments" ("condition", "createdAt")`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    // Postgres can't drop enum values: rows using them are mapped back / removed.
    await q.query(`DELETE FROM "vendor_ledger_entries" WHERE "type"::text IN ('compensation', 'penalty')`);
    await q.query(
      `UPDATE "return_requests" SET reason = CASE reason::text WHEN 'defective' THEN 'quality' WHEN 'expired' THEN 'quality' WHEN 'missing_item' THEN 'other' ELSE reason::text END::"return_requests_reason_enum"`,
    );
    await q.query(`DROP TABLE IF EXISTS "inventory_adjustments"`);
    await q.query(`DROP TABLE IF EXISTS "courier_claims"`);
    await q.query(
      `ALTER TABLE "categories" DROP COLUMN IF EXISTS "allowReplacement", DROP COLUMN IF EXISTS "returnReasons", DROP COLUMN IF EXISTS "returnWindowHours"`,
    );
    await q.query(`DROP INDEX IF EXISTS "public"."UQ_vendor_orders_replacement"`);
    await q.query(`ALTER TABLE "vendor_orders" DROP COLUMN IF EXISTS "replacementForReturnId"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_return_requests_responsibility"`);
    for (const c of [
      'pickupAwb',
      'pickupCarrier',
      'pickupStatus',
      'pickupRequired',
      'replacementVendorOrderId',
      'inspectionNote',
      'inspectionCondition',
      'vendorPenalty',
      'customerDeduction',
      'grossAmount',
      'responsibility',
      'resolution',
    ]) {
      await q.query(`ALTER TABLE "return_requests" DROP COLUMN IF EXISTS "${c}"`);
    }
  }
}

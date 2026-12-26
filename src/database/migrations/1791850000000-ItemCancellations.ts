import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Cancelling some units of a package before it ships (out of stock, customer changed their mind).
 * Each cancellation is recorded with its own refund status so a failed refund can be retried.
 */
export class ItemCancellations1791850000000 implements MigrationInterface {
  name = 'ItemCancellations1791850000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "order_items" ADD COLUMN "cancelledQuantity" integer NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "vendor_orders" ADD COLUMN "cancelledAmount" bigint NOT NULL DEFAULT 0`);
    await q.query(`CREATE TABLE "item_cancellations" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorOrderId" uuid NOT NULL,
      "items" jsonb NOT NULL,
      "amount" bigint NOT NULL,
      "earningCut" bigint NOT NULL,
      "earningShare" numeric(9,6) NOT NULL,
      "refundStatus" character varying(12) NOT NULL DEFAULT 'none',
      "refundReference" character varying(100),
      "reason" character varying(300) NOT NULL,
      "actorRole" character varying(12) NOT NULL,
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_item_cancellations" PRIMARY KEY ("id"),
      CONSTRAINT "FK_item_cancellations_vendor_order" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE CASCADE,
      CONSTRAINT "CHK_item_cancellations_refund" CHECK ("refundStatus" IN ('none', 'pending', 'processed', 'failed', 'superseded')),
      CONSTRAINT "CHK_item_cancellations_amount" CHECK ("amount" >= 0)
    )`);
    await q.query(`CREATE INDEX "IDX_item_cancellations_vo" ON "item_cancellations" ("vendorOrderId", "createdAt")`);
    await q.query(
      `CREATE INDEX "IDX_item_cancellations_failed" ON "item_cancellations" ("createdAt") WHERE "refundStatus" = 'failed'`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "item_cancellations"`);
    await q.query(`ALTER TABLE "vendor_orders" DROP COLUMN "cancelledAmount"`);
    await q.query(`ALTER TABLE "order_items" DROP COLUMN "cancelledQuantity"`);
  }
}

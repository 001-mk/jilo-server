import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Customer returns, GST invoices/credit notes, TCS/TDS withholding, notifications, product Q&A,
 * seller holiday mode, cart reminders and AI review summaries. Additive only: existing rows keep
 * their behaviour (no withholding is posted for sales delivered before this runs).
 */
export class ReturnsTaxesEngagement1791710000000 implements MigrationInterface {
  name = 'ReturnsTaxesEngagement1791710000000';

  public async up(q: QueryRunner): Promise<void> {
    // ---- catalog / orders / vendors columns
    await q.query(`ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "returnWindowDays" smallint`);
    await q.query(`ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "hsnCode" character varying(8)`);
    await q.query(`ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "hsnCode" character varying(8)`);
    await q.query(`ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "tcsAmount" bigint NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "vendor_orders" ADD COLUMN IF NOT EXISTS "tdsAmount" bigint NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "vendors" ADD COLUMN IF NOT EXISTS "holidayUntil" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "vendors" ADD COLUMN IF NOT EXISTS "holidayMessage" character varying(200)`);

    // ---- ledger: withholding types, per-return postings
    for (const value of ['tcs', 'tcs_reversal', 'tds', 'tds_reversal']) {
      await q.query(`ALTER TYPE "public"."vendor_ledger_entries_type_enum" ADD VALUE IF NOT EXISTS '${value}'`);
    }
    await q.query(`ALTER TABLE "vendor_ledger_entries" ADD COLUMN IF NOT EXISTS "returnRequestId" uuid`);
    await q.query(`ALTER TABLE "vendor_ledger_entries" DROP CONSTRAINT IF EXISTS "UQ_9c896a81dabc4b27dbfa03fa866"`);
    await q.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "UQ_ledger_type_vendor_order" ON "vendor_ledger_entries" ("type", "vendorOrderId") WHERE "returnRequestId" IS NULL`,
    );
    await q.query(
      `ALTER TABLE "vendor_ledger_entries" ADD CONSTRAINT "UQ_ledger_type_return_request" UNIQUE ("type", "returnRequestId")`,
    );

    // ---- returns
    await q.query(
      `CREATE TYPE "public"."return_requests_status_enum" AS ENUM('requested', 'approved', 'rejected', 'received', 'cancelled')`,
    );
    await q.query(
      `CREATE TYPE "public"."return_requests_reason_enum" AS ENUM('damaged', 'wrong_item', 'not_as_described', 'size_fit', 'quality', 'no_longer_needed', 'other')`,
    );
    await q.query(
      `CREATE TYPE "public"."return_requests_refundstatus_enum" AS ENUM('none', 'pending', 'processed', 'failed')`,
    );
    await q.query(`CREATE TABLE "return_requests" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "returnNumber" character varying(40) NOT NULL,
      "vendorOrderId" uuid NOT NULL,
      "orderId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "status" "public"."return_requests_status_enum" NOT NULL DEFAULT 'requested',
      "reason" "public"."return_requests_reason_enum" NOT NULL,
      "comment" character varying(1000) NOT NULL DEFAULT '',
      "images" jsonb NOT NULL DEFAULT '[]',
      "items" jsonb NOT NULL,
      "refundAmount" bigint NOT NULL,
      "decisionNote" character varying(500),
      "escalated" boolean NOT NULL DEFAULT false,
      "escalationNote" character varying(500),
      "refundStatus" "public"."return_requests_refundstatus_enum" NOT NULL DEFAULT 'none',
      "refundReference" character varying(120),
      "restocked" boolean NOT NULL DEFAULT false,
      "decidedAt" TIMESTAMP WITH TIME ZONE,
      "receivedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_return_requests" PRIMARY KEY ("id"),
      CONSTRAINT "FK_return_requests_vendor_order" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE RESTRICT
    )`);
    await q.query(`CREATE UNIQUE INDEX "IDX_return_requests_number" ON "return_requests" ("returnNumber")`);
    await q.query(`CREATE INDEX "IDX_return_requests_vendor_order" ON "return_requests" ("vendorOrderId")`);
    await q.query(`CREATE INDEX "IDX_return_requests_vendor" ON "return_requests" ("vendorId", "status", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_return_requests_user" ON "return_requests" ("userId", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_return_requests_status" ON "return_requests" ("status", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_return_requests_refund_ref" ON "return_requests" ("refundReference")`);

    // ---- GST documents
    await q.query(`CREATE TABLE "tax_documents" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "kind" character varying(12) NOT NULL,
      "number" character varying(16) NOT NULL,
      "financialYear" character varying(7) NOT NULL,
      "vendorId" uuid NOT NULL,
      "vendorOrderId" uuid NOT NULL,
      "returnRequestId" uuid,
      "data" jsonb NOT NULL,
      "issuedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_tax_documents" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_tax_documents_vendor_number" UNIQUE ("vendorId", "number")
    )`);
    await q.query(`CREATE INDEX "IDX_tax_documents_vendor_issued" ON "tax_documents" ("vendorId", "issuedAt")`);
    await q.query(`CREATE INDEX "IDX_tax_documents_vendor_order" ON "tax_documents" ("vendorOrderId")`);
    await q.query(`CREATE UNIQUE INDEX "IDX_tax_documents_return" ON "tax_documents" ("returnRequestId")`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_tax_documents_invoice_per_package" ON "tax_documents" ("vendorOrderId") WHERE "kind" = 'invoice'`,
    );
    await q.query(`CREATE TABLE "invoice_sequences" (
      "vendorId" uuid NOT NULL,
      "financialYear" character varying(7) NOT NULL,
      "kind" character varying(12) NOT NULL,
      "last" integer NOT NULL,
      CONSTRAINT "PK_invoice_sequences" PRIMARY KEY ("vendorId", "financialYear", "kind")
    )`);

    // ---- notifications
    await q.query(`CREATE TABLE "notifications" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "userId" uuid NOT NULL,
      "type" character varying(60) NOT NULL,
      "title" character varying(160) NOT NULL,
      "body" character varying(500) NOT NULL DEFAULT '',
      "link" character varying(300),
      "readAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_notifications" PRIMARY KEY ("id"),
      CONSTRAINT "FK_notifications_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_notifications_user_created" ON "notifications" ("userId", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_notifications_user_read" ON "notifications" ("userId", "readAt")`);
    await q.query(`CREATE INDEX "IDX_notifications_read" ON "notifications" ("readAt")`);

    // ---- product Q&A
    await q.query(`CREATE TABLE "product_questions" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "productId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "userName" character varying(80) NOT NULL,
      "question" character varying(500) NOT NULL,
      "answer" character varying(1000),
      "answeredAt" TIMESTAMP WITH TIME ZONE,
      "status" character varying(12) NOT NULL DEFAULT 'published',
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_product_questions" PRIMARY KEY ("id"),
      CONSTRAINT "FK_product_questions_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE
    )`);
    await q.query(
      `CREATE INDEX "IDX_product_questions_product" ON "product_questions" ("productId", "status", "createdAt")`,
    );
    await q.query(`CREATE INDEX "IDX_product_questions_vendor" ON "product_questions" ("vendorId", "answeredAt")`);

    // ---- engagement & AI
    await q.query(`CREATE TABLE "cart_reminders" (
      "userId" uuid NOT NULL,
      "sentAt" TIMESTAMP WITH TIME ZONE NOT NULL,
      CONSTRAINT "PK_cart_reminders" PRIMARY KEY ("userId"),
      CONSTRAINT "FK_cart_reminders_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE TABLE "product_review_summaries" (
      "productId" uuid NOT NULL,
      "summary" character varying(600) NOT NULL,
      "pros" jsonb NOT NULL DEFAULT '[]',
      "cons" jsonb NOT NULL DEFAULT '[]',
      "reviewCount" integer NOT NULL,
      "generatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_product_review_summaries" PRIMARY KEY ("productId"),
      CONSTRAINT "FK_product_review_summaries_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE
    )`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "product_review_summaries"`);
    await q.query(`DROP TABLE IF EXISTS "cart_reminders"`);
    await q.query(`DROP TABLE IF EXISTS "product_questions"`);
    await q.query(`DROP TABLE IF EXISTS "notifications"`);
    await q.query(`DROP TABLE IF EXISTS "invoice_sequences"`);
    await q.query(`DROP TABLE IF EXISTS "tax_documents"`);
    await q.query(`DROP TABLE IF EXISTS "return_requests"`);
    await q.query(`DROP TYPE IF EXISTS "public"."return_requests_refundstatus_enum"`);
    await q.query(`DROP TYPE IF EXISTS "public"."return_requests_reason_enum"`);
    await q.query(`DROP TYPE IF EXISTS "public"."return_requests_status_enum"`);
    // Ledger: withholding rows must go before the old unique constraint can come back.
    await q.query(
      `DELETE FROM "vendor_ledger_entries" WHERE "returnRequestId" IS NOT NULL OR "type"::text IN ('tcs', 'tcs_reversal', 'tds', 'tds_reversal')`,
    );
    await q.query(`ALTER TABLE "vendor_ledger_entries" DROP CONSTRAINT IF EXISTS "UQ_ledger_type_return_request"`);
    await q.query(`DROP INDEX IF EXISTS "public"."UQ_ledger_type_vendor_order"`);
    await q.query(
      `ALTER TABLE "vendor_ledger_entries" ADD CONSTRAINT "UQ_9c896a81dabc4b27dbfa03fa866" UNIQUE ("type", "vendorOrderId")`,
    );
    await q.query(`ALTER TABLE "vendor_ledger_entries" DROP COLUMN IF EXISTS "returnRequestId"`);
    // Postgres cannot drop enum values; the four unused values stay on the type.
    await q.query(`ALTER TABLE "vendors" DROP COLUMN IF EXISTS "holidayMessage"`);
    await q.query(`ALTER TABLE "vendors" DROP COLUMN IF EXISTS "holidayUntil"`);
    await q.query(`ALTER TABLE "vendor_orders" DROP COLUMN IF EXISTS "tdsAmount"`);
    await q.query(`ALTER TABLE "vendor_orders" DROP COLUMN IF EXISTS "tcsAmount"`);
    await q.query(`ALTER TABLE "order_items" DROP COLUMN IF EXISTS "hsnCode"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "hsnCode"`);
    await q.query(`ALTER TABLE "categories" DROP COLUMN IF EXISTS "returnWindowDays"`);
  }
}

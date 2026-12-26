import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Trust & safety and financial controls: chargebacks (payment disputes), order risk scoring, payout
 * approval (maker-checker), integration failure log, local delivery OTP, seller agreement versions,
 * price history (trigger), customer product reports, variant batch/expiry, late dispatch, gateway fees.
 */
export class TrustAndSafety1791780000000 implements MigrationInterface {
  name = 'TrustAndSafety1791780000000';

  public async up(q: QueryRunner): Promise<void> {
    // ---------- chargebacks ----------
    await q.query(`CREATE TABLE "payment_disputes" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "providerDisputeId" character varying(40) NOT NULL,
      "providerPaymentId" character varying(64) NOT NULL,
      "paymentId" uuid,
      "orderId" uuid,
      "amount" bigint NOT NULL,
      "reasonCode" character varying(80),
      "phase" character varying(20),
      "status" character varying(20) NOT NULL DEFAULT 'open',
      "respondBy" TIMESTAMP WITH TIME ZONE,
      "note" character varying(1000),
      "recovered" bigint NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_payment_disputes" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_payment_disputes_provider" UNIQUE ("providerDisputeId")
    )`);
    await q.query(`CREATE INDEX "IDX_payment_disputes_status" ON "payment_disputes" ("status", "respondBy")`);
    await q.query(`CREATE INDEX "IDX_payment_disputes_order" ON "payment_disputes" ("orderId")`);
    await q.query(`ALTER TABLE "payments" ADD COLUMN "fee" bigint, ADD COLUMN "feeTax" bigint`);
    await q.query(`ALTER TYPE "public"."vendor_ledger_entries_type_enum" ADD VALUE IF NOT EXISTS 'chargeback'`);

    // ---------- fraud / risk ----------
    await q.query(`ALTER TABLE "orders"
      ADD COLUMN "riskScore" smallint NOT NULL DEFAULT 0,
      ADD COLUMN "riskReasons" text array NOT NULL DEFAULT '{}',
      ADD COLUMN "riskReviewedAt" TIMESTAMP WITH TIME ZONE,
      ADD COLUMN "riskReviewedById" uuid,
      ADD COLUMN "clientIp" character varying(45)`);
    await q.query(
      `CREATE INDEX "IDX_orders_risk" ON "orders" ("riskScore", "createdAt") WHERE "riskScore" >= 40 AND "riskReviewedAt" IS NULL`,
    );
    // Fraud checks at checkout (same phone on other accounts, orders from one IP) and the admin order list.
    await q.query(`CREATE INDEX "IDX_orders_phone" ON "orders" (("shippingAddress"->>'phone'), "createdAt")`);
    await q.query(
      `CREATE INDEX "IDX_orders_client_ip" ON "orders" ("clientIp", "createdAt") WHERE "clientIp" IS NOT NULL`,
    );
    await q.query(`CREATE INDEX "IDX_orders_created" ON "orders" ("createdAt")`);

    // ---------- payout approval (maker-checker) ----------
    await q.query(`ALTER TABLE "payouts"
      ADD COLUMN "approvalStatus" character varying(12) NOT NULL DEFAULT 'not_required',
      ADD COLUMN "approvedById" uuid,
      ADD COLUMN "approvedAt" TIMESTAMP WITH TIME ZONE`);

    // ---------- integration failures ----------
    await q.query(`CREATE TABLE "integration_failures" (
      "id" bigserial NOT NULL,
      "provider" character varying(20) NOT NULL,
      "operation" character varying(60) NOT NULL,
      "message" character varying(500) NOT NULL,
      "ref" character varying(120),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_integration_failures" PRIMARY KEY ("id")
    )`);
    await q.query(`CREATE INDEX "IDX_integration_failures_recent" ON "integration_failures" ("createdAt", "provider")`);

    // ---------- delivery proof (local delivery OTP) & late dispatch ----------
    await q.query(`ALTER TABLE "vendor_orders"
      ADD COLUMN "deliveryOtp" character varying(6),
      ADD COLUMN "deliveryProof" character varying(20),
      ADD COLUMN "dispatchLateAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(
      `CREATE INDEX "IDX_vendor_orders_late" ON "vendor_orders" ("vendorId", "dispatchLateAt") WHERE "dispatchLateAt" IS NOT NULL`,
    );
    await q.query(
      `CREATE INDEX "IDX_vendor_orders_to_dispatch" ON "vendor_orders" ("createdAt") WHERE "dispatchLateAt" IS NULL AND status IN ('pending', 'confirmed', 'processing')`,
    );

    // ---------- seller agreement ----------
    await q.query(`CREATE TABLE "seller_agreements" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "version" integer NOT NULL,
      "title" character varying(120) NOT NULL,
      "body" text NOT NULL,
      "summary" character varying(500),
      "publishedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "publishedById" uuid,
      CONSTRAINT "PK_seller_agreements" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_seller_agreements_version" UNIQUE ("version")
    )`);
    await q.query(`CREATE TABLE "seller_agreement_acceptances" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "agreementId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "ip" character varying(45),
      "userAgent" character varying(300),
      "acceptedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_seller_agreement_acceptances" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_seller_agreement_acceptance" UNIQUE ("vendorId", "agreementId"),
      CONSTRAINT "FK_agreement_acceptance_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_agreement_acceptance_agreement" FOREIGN KEY ("agreementId") REFERENCES "seller_agreements"("id") ON DELETE RESTRICT
    )`);

    // ---------- price history: every change to a variant's prices ----------
    await q.query(`CREATE TABLE "price_history" (
      "id" bigserial NOT NULL,
      "variantId" uuid NOT NULL,
      "productId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "price" bigint NOT NULL,
      "vendorPrice" bigint NOT NULL,
      "compareAtPrice" bigint,
      "actorId" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_price_history" PRIMARY KEY ("id")
    )`);
    await q.query(`CREATE INDEX "IDX_price_history_variant" ON "price_history" ("variantId", "createdAt")`);
    await q.query(`CREATE OR REPLACE FUNCTION log_price_change() RETURNS trigger AS $$
      DECLARE actor text := NULLIF(current_setting('app.actor_id', true), '');
      BEGIN
        IF TG_OP = 'INSERT' OR NEW.price IS DISTINCT FROM OLD.price OR NEW."vendorPrice" IS DISTINCT FROM OLD."vendorPrice"
           OR NEW."compareAtPrice" IS DISTINCT FROM OLD."compareAtPrice" THEN
          INSERT INTO price_history ("variantId", "productId", "vendorId", price, "vendorPrice", "compareAtPrice", "actorId")
          VALUES (NEW.id, NEW."productId", NEW."vendorId", NEW.price, NEW."vendorPrice", NEW."compareAtPrice", actor::uuid);
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await q.query(
      `CREATE TRIGGER "TRG_product_variants_price" AFTER INSERT OR UPDATE OF price, "vendorPrice", "compareAtPrice" ON "product_variants" FOR EACH ROW EXECUTE FUNCTION log_price_change()`,
    );
    await q.query(`INSERT INTO price_history ("variantId", "productId", "vendorId", price, "vendorPrice", "compareAtPrice")
      SELECT id, "productId", "vendorId", price, "vendorPrice", "compareAtPrice" FROM product_variants`);

    // ---------- customer product reports ----------
    await q.query(`CREATE TABLE "product_reports" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "productId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "reason" character varying(20) NOT NULL,
      "details" character varying(1000),
      "status" character varying(12) NOT NULL DEFAULT 'open',
      "resolution" character varying(500),
      "resolvedById" uuid,
      "resolvedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_product_reports" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_product_reports_user" UNIQUE ("productId", "userId"),
      CONSTRAINT "FK_product_reports_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_product_reports_open" ON "product_reports" ("status", "createdAt")`);

    // ---------- batch & expiry ----------
    await q.query(
      `ALTER TABLE "product_variants" ADD COLUMN "batchNumber" character varying(40), ADD COLUMN "expiresOn" date`,
    );
    await q.query(
      `CREATE INDEX "IDX_product_variants_expiry" ON "product_variants" ("expiresOn") WHERE "expiresOn" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_product_variants_expiry"`);
    await q.query(
      `ALTER TABLE "product_variants" DROP COLUMN IF EXISTS "expiresOn", DROP COLUMN IF EXISTS "batchNumber"`,
    );
    await q.query(`DROP TABLE IF EXISTS "product_reports"`);
    await q.query(`DROP TRIGGER IF EXISTS "TRG_product_variants_price" ON "product_variants"`);
    await q.query(`DROP FUNCTION IF EXISTS log_price_change()`);
    await q.query(`DROP TABLE IF EXISTS "price_history"`);
    await q.query(`DROP TABLE IF EXISTS "seller_agreement_acceptances"`);
    await q.query(`DROP TABLE IF EXISTS "seller_agreements"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_vendor_orders_to_dispatch"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_vendor_orders_late"`);
    await q.query(
      `ALTER TABLE "vendor_orders" DROP COLUMN IF EXISTS "dispatchLateAt", DROP COLUMN IF EXISTS "deliveryProof", DROP COLUMN IF EXISTS "deliveryOtp"`,
    );
    await q.query(`DROP TABLE IF EXISTS "integration_failures"`);
    await q.query(
      `ALTER TABLE "payouts" DROP COLUMN IF EXISTS "approvedAt", DROP COLUMN IF EXISTS "approvedById", DROP COLUMN IF EXISTS "approvalStatus"`,
    );
    for (const i of ['IDX_orders_created', 'IDX_orders_client_ip', 'IDX_orders_phone', 'IDX_orders_risk']) {
      await q.query(`DROP INDEX IF EXISTS "public"."${i}"`);
    }
    await q.query(
      `ALTER TABLE "orders" DROP COLUMN IF EXISTS "clientIp", DROP COLUMN IF EXISTS "riskReviewedById", DROP COLUMN IF EXISTS "riskReviewedAt", DROP COLUMN IF EXISTS "riskReasons", DROP COLUMN IF EXISTS "riskScore"`,
    );
    await q.query(`DELETE FROM "vendor_ledger_entries" WHERE "type"::text = 'chargeback'`);
    await q.query(`ALTER TABLE "payments" DROP COLUMN IF EXISTS "feeTax", DROP COLUMN IF EXISTS "fee"`);
    await q.query(`DROP TABLE IF EXISTS "payment_disputes"`);
  }
}

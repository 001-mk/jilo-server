import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Flash sales: staff create a time-boxed sale; sellers join with a lower price per variant and an
 * optional quantity limit. A job applies the sale price at the start (keeping the original) and puts it
 * back at the end or when the limit sells out. While a variant is in a live sale, its seller price and
 * MRP can't be changed by anything except that job (trigger below), so the original is never lost.
 */
export class FlashSales1791870000000 implements MigrationInterface {
  name = 'FlashSales1791870000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "flash_sales" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "title" character varying(120) NOT NULL,
      "slug" character varying(80) NOT NULL,
      "description" character varying(500),
      "bannerUrl" character varying(512),
      "startsAt" TIMESTAMP WITH TIME ZONE NOT NULL,
      "endsAt" TIMESTAMP WITH TIME ZONE NOT NULL,
      "minDiscountPercent" numeric(5,2) NOT NULL DEFAULT 10,
      "cancelledAt" TIMESTAMP WITH TIME ZONE,
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_flash_sales" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_flash_sales_slug" UNIQUE ("slug"),
      CONSTRAINT "CHK_flash_sales_window" CHECK ("endsAt" > "startsAt"),
      CONSTRAINT "CHK_flash_sales_discount" CHECK ("minDiscountPercent" >= 0 AND "minDiscountPercent" < 100)
    )`);
    await q.query(`CREATE INDEX "IDX_flash_sales_window" ON "flash_sales" ("startsAt", "endsAt") WHERE "cancelledAt" IS NULL`);

    await q.query(`CREATE TABLE "flash_sale_items" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "saleId" uuid NOT NULL,
      "variantId" uuid NOT NULL,
      "productId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "saleVendorPrice" bigint NOT NULL,
      "originalVendorPrice" bigint,
      "quantityLimit" integer,
      "soldCount" integer NOT NULL DEFAULT 0,
      "state" character varying(10) NOT NULL DEFAULT 'joined',
      "endReason" character varying(30),
      "appliedAt" TIMESTAMP WITH TIME ZONE,
      "revertedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_flash_sale_items" PRIMARY KEY ("id"),
      CONSTRAINT "FK_flash_sale_items_sale" FOREIGN KEY ("saleId") REFERENCES "flash_sales"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_flash_sale_items_variant" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE CASCADE,
      CONSTRAINT "UQ_flash_sale_items_sale_variant" UNIQUE ("saleId", "variantId"),
      CONSTRAINT "CHK_flash_sale_items_state" CHECK ("state" IN ('joined', 'live', 'ended', 'removed')),
      CONSTRAINT "CHK_flash_sale_items_price" CHECK ("saleVendorPrice" > 0),
      CONSTRAINT "CHK_flash_sale_items_limit" CHECK ("quantityLimit" IS NULL OR "quantityLimit" > 0)
    )`);
    // A variant is live in at most one sale at a time.
    await q.query(`CREATE UNIQUE INDEX "UQ_flash_sale_items_live_variant" ON "flash_sale_items" ("variantId") WHERE "state" = 'live'`);
    await q.query(`CREATE INDEX "IDX_flash_sale_items_sale_state" ON "flash_sale_items" ("saleId", "state")`);
    await q.query(`CREATE INDEX "IDX_flash_sale_items_vendor" ON "flash_sale_items" ("vendorId", "createdAt")`);

    // Only the flash-sale job (which sets app.flash_sale = 'on' for its transaction) may change the
    // seller price or MRP of a variant that is live in a sale.
    await q.query(`CREATE OR REPLACE FUNCTION flash_sale_price_lock() RETURNS trigger AS $$
      BEGIN
        IF (NEW."vendorPrice" IS DISTINCT FROM OLD."vendorPrice" OR NEW."compareAtPrice" IS DISTINCT FROM OLD."compareAtPrice")
           AND COALESCE(current_setting('app.flash_sale', true), '') <> 'on'
           AND EXISTS (SELECT 1 FROM flash_sale_items WHERE "variantId" = NEW.id AND "state" = 'live') THEN
          RAISE EXCEPTION 'FLASH_SALE_LOCKED: % is in a live flash sale', NEW.sku USING ERRCODE = 'P0001';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await q.query(`CREATE TRIGGER "TRG_flash_sale_price_lock" BEFORE UPDATE ON "product_variants"
      FOR EACH ROW EXECUTE FUNCTION flash_sale_price_lock()`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Never leave sale prices behind: put live variants back to their original seller price first.
    // (Customer prices follow on the next commission re-price, or run it from Commission & markup.)
    await q.query(`DROP TRIGGER IF EXISTS "TRG_flash_sale_price_lock" ON "product_variants"`);
    await q.query(
      `UPDATE product_variants pv SET "vendorPrice" = f."originalVendorPrice"
       FROM flash_sale_items f WHERE f."variantId" = pv.id AND f.state = 'live' AND f."originalVendorPrice" IS NOT NULL`,
    );
    await q.query(`DROP FUNCTION IF EXISTS flash_sale_price_lock()`);
    await q.query(`DROP TABLE "flash_sale_items"`);
    await q.query(`DROP TABLE "flash_sales"`);
  }
}

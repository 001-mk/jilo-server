import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Admin-controlled master catalog: a real brands table (built from the brand names already on
 * products), vendor catalog requests (category / subcategory / brand / brand authorization) with
 * documents, requesters (merged duplicates) and history, product links to pending requests,
 * category attributes, product specs, and drafts without a category while a request is pending.
 */
export class CatalogRequests1791800000000 implements MigrationInterface {
  name = 'CatalogRequests1791800000000';

  public async up(q: QueryRunner): Promise<void> {
    // ---------- brands ----------
    await q.query(`CREATE TABLE "brands" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "name" character varying(80) NOT NULL,
      "slug" character varying(100) NOT NULL,
      "normalizedName" character varying(80) NOT NULL,
      "description" character varying(1000),
      "logoUrl" character varying(512),
      "website" character varying(300),
      "isActive" boolean NOT NULL DEFAULT true,
      "requiresAuthorization" boolean NOT NULL DEFAULT false,
      "ownerVendorId" uuid,
      "kind" character varying(10) NOT NULL DEFAULT 'brand',
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_brands" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_brands_slug" UNIQUE ("slug"),
      CONSTRAINT "FK_brands_owner" FOREIGN KEY ("ownerVendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    // One public brand per normalised name; each store has at most one "own brand".
    await q.query(
      `CREATE UNIQUE INDEX "UQ_brands_normalized" ON "brands" ("normalizedName") WHERE "ownerVendorId" IS NULL`,
    );
    await q.query(
      `CREATE UNIQUE INDEX "UQ_brands_owner" ON "brands" ("ownerVendorId") WHERE "ownerVendorId" IS NOT NULL`,
    );
    await q.query(`INSERT INTO "brands" (name, slug, "normalizedName", description, kind) VALUES
      ('Unbranded / Generic', 'generic', 'unbrandedgeneric', 'Products sold without a brand name.', 'generic')`);
    // Existing free-text brands become master brands (first spelling wins).
    await q.query(`INSERT INTO "brands" (name, slug, "normalizedName")
      SELECT DISTINCT ON (n) b, LEFT(REGEXP_REPLACE(LOWER(b), '[^a-z0-9]+', '-', 'g'), 80) || '-' || SUBSTR(md5(n), 1, 6), n
        FROM (SELECT TRIM(brand) AS b, REGEXP_REPLACE(LOWER(brand), '[^a-z0-9]', '', 'g') AS n FROM products WHERE brand IS NOT NULL AND TRIM(brand) <> '') x
       WHERE n <> '' AND n <> 'unbrandedgeneric' ORDER BY n, b
      ON CONFLICT DO NOTHING`);
    await q.query(`ALTER TABLE "products" ADD COLUMN "brandId" uuid, ADD COLUMN "specs" jsonb NOT NULL DEFAULT '{}'`);
    await q.query(`UPDATE products p SET "brandId" = b.id, brand = b.name FROM brands b
      WHERE b."ownerVendorId" IS NULL AND b."normalizedName" = REGEXP_REPLACE(LOWER(p.brand), '[^a-z0-9]', '', 'g')`);
    await q.query(
      `ALTER TABLE "products" ADD CONSTRAINT "FK_products_brand" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE RESTRICT`,
    );
    await q.query(`CREATE INDEX "IDX_products_brand_id" ON "products" ("brandId")`);
    // A draft may wait for its new category to be approved.
    await q.query(`ALTER TABLE "products" ALTER COLUMN "categoryId" DROP NOT NULL`);

    await q.query(`CREATE TABLE "brand_authorizations" (
      "brandId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "approvedById" uuid,
      "approvedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_brand_authorizations" PRIMARY KEY ("brandId", "vendorId"),
      CONSTRAINT "FK_brand_auth_brand" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_brand_auth_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);

    // ---------- catalog requests ----------
    await q.query(
      `CREATE TYPE "public"."catalog_request_status" AS ENUM ('pending', 'under_review', 'revision_required', 'approved', 'rejected', 'merged', 'cancelled')`,
    );
    await q.query(`CREATE TABLE "catalog_requests" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "number" character varying(20) NOT NULL,
      "type" character varying(20) NOT NULL,
      "vendorId" uuid NOT NULL,
      "name" character varying(80) NOT NULL,
      "normalizedName" character varying(80) NOT NULL,
      "parentId" uuid,
      "brandId" uuid,
      "description" character varying(1000) NOT NULL DEFAULT '',
      "imageUrl" character varying(512),
      "website" character varying(300),
      "sampleProduct" character varying(200) NOT NULL DEFAULT '',
      "reason" character varying(1000) NOT NULL DEFAULT '',
      "status" "public"."catalog_request_status" NOT NULL DEFAULT 'pending',
      "adminNote" character varying(1000),
      "resolvedCategoryId" uuid,
      "resolvedBrandId" uuid,
      "mapped" boolean NOT NULL DEFAULT false,
      "mergedIntoId" uuid,
      "reviewedById" uuid,
      "reviewedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_catalog_requests" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_catalog_requests_number" UNIQUE ("number"),
      CONSTRAINT "FK_catalog_requests_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_catalog_requests_parent" FOREIGN KEY ("parentId") REFERENCES "categories"("id") ON DELETE SET NULL,
      CONSTRAINT "FK_catalog_requests_brand" FOREIGN KEY ("brandId") REFERENCES "brands"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_catalog_requests_merged" FOREIGN KEY ("mergedIntoId") REFERENCES "catalog_requests"("id") ON DELETE SET NULL
    )`);
    await q.query(`CREATE INDEX "IDX_catalog_requests_status" ON "catalog_requests" ("status", "type", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_catalog_requests_vendor" ON "catalog_requests" ("vendorId", "createdAt")`);
    await q.query(
      `CREATE INDEX "IDX_catalog_requests_open_name" ON "catalog_requests" ("type", "normalizedName") WHERE status IN ('pending', 'under_review', 'revision_required')`,
    );
    await q.query(`CREATE TABLE "catalog_request_requesters" (
      "requestId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_catalog_request_requesters" PRIMARY KEY ("requestId", "vendorId"),
      CONSTRAINT "FK_crr_request" FOREIGN KEY ("requestId") REFERENCES "catalog_requests"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_crr_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE TABLE "catalog_request_documents" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "requestId" uuid NOT NULL,
      "fileKey" character varying(300) NOT NULL,
      "fileName" character varying(200) NOT NULL,
      "contentType" character varying(60) NOT NULL,
      "size" integer NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_catalog_request_documents" PRIMARY KEY ("id"),
      CONSTRAINT "FK_crd_request" FOREIGN KEY ("requestId") REFERENCES "catalog_requests"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE TABLE "catalog_request_history" (
      "id" bigserial NOT NULL,
      "requestId" uuid NOT NULL,
      "action" character varying(30) NOT NULL,
      "fromStatus" character varying(20),
      "toStatus" character varying(20),
      "note" character varying(1000),
      "actorId" uuid,
      "actorRole" character varying(10) NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_catalog_request_history" PRIMARY KEY ("id"),
      CONSTRAINT "FK_crh_request" FOREIGN KEY ("requestId") REFERENCES "catalog_requests"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_crh_request" ON "catalog_request_history" ("requestId", "createdAt")`);
    await q.query(`CREATE TABLE "product_catalog_requests" (
      "productId" uuid NOT NULL,
      "requestId" uuid NOT NULL,
      CONSTRAINT "PK_product_catalog_requests" PRIMARY KEY ("productId", "requestId"),
      CONSTRAINT "FK_pcr_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_pcr_request" FOREIGN KEY ("requestId") REFERENCES "catalog_requests"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_pcr_request" ON "product_catalog_requests" ("requestId")`);

    // ---------- category attributes ----------
    await q.query(`CREATE TABLE "category_attributes" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "categoryId" uuid NOT NULL,
      "key" character varying(40) NOT NULL,
      "label" character varying(60) NOT NULL,
      "level" character varying(10) NOT NULL DEFAULT 'product',
      "type" character varying(10) NOT NULL DEFAULT 'text',
      "options" text array NOT NULL DEFAULT '{}',
      "unit" character varying(20),
      "required" boolean NOT NULL DEFAULT false,
      "position" integer NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_category_attributes" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_category_attributes_key" UNIQUE ("categoryId", "key"),
      CONSTRAINT "FK_category_attributes_category" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE CASCADE
    )`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "category_attributes"`);
    await q.query(`DROP TABLE IF EXISTS "product_catalog_requests"`);
    await q.query(`DROP TABLE IF EXISTS "catalog_request_history"`);
    await q.query(`DROP TABLE IF EXISTS "catalog_request_documents"`);
    await q.query(`DROP TABLE IF EXISTS "catalog_request_requesters"`);
    await q.query(`DROP TABLE IF EXISTS "catalog_requests"`);
    await q.query(`DROP TYPE IF EXISTS "public"."catalog_request_status"`);
    await q.query(`DROP TABLE IF EXISTS "brand_authorizations"`);
    // Drafts that never got a category can't survive the NOT NULL constraint.
    await q.query(`DELETE FROM products WHERE "categoryId" IS NULL`);
    await q.query(`ALTER TABLE "products" ALTER COLUMN "categoryId" SET NOT NULL`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_products_brand_id"`);
    await q.query(`ALTER TABLE "products" DROP CONSTRAINT IF EXISTS "FK_products_brand"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "specs", DROP COLUMN IF EXISTS "brandId"`);
    await q.query(`DROP TABLE IF EXISTS "brands"`);
  }
}

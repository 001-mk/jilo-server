import { MigrationInterface, QueryRunner } from 'typeorm';

/** Seller shop pages: each store's own design (theme, sections, about, policies), banners and followers. */
export class VendorStorefronts1791790000000 implements MigrationInterface {
  name = 'VendorStorefronts1791790000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "vendor_storefronts" (
      "vendorId" uuid NOT NULL,
      "themeColor" character varying(7) NOT NULL DEFAULT '#FF7900',
      "tagline" character varying(120),
      "announcement" character varying(160),
      "about" text NOT NULL DEFAULT '',
      "shippingPolicy" text NOT NULL DEFAULT '',
      "returnPolicy" text NOT NULL DEFAULT '',
      "sections" jsonb NOT NULL DEFAULT '["banners","offers","featured","categories","new","bestsellers","reviews"]',
      "featuredProductIds" uuid array NOT NULL DEFAULT '{}',
      "social" jsonb NOT NULL DEFAULT '{}',
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_storefronts" PRIMARY KEY ("vendorId"),
      CONSTRAINT "FK_vendor_storefronts_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE TABLE "vendor_banners" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "imageUrl" character varying(512) NOT NULL,
      "mobileImageUrl" character varying(512),
      "title" character varying(80),
      "subtitle" character varying(160),
      "ctaLabel" character varying(30),
      "link" character varying(200),
      "position" integer NOT NULL DEFAULT 0,
      "isActive" boolean NOT NULL DEFAULT true,
      "startsAt" TIMESTAMP WITH TIME ZONE,
      "endsAt" TIMESTAMP WITH TIME ZONE,
      "hiddenByAdmin" boolean NOT NULL DEFAULT false,
      "hiddenReason" character varying(300),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_banners" PRIMARY KEY ("id"),
      CONSTRAINT "FK_vendor_banners_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_vendor_banners_vendor" ON "vendor_banners" ("vendorId", "position")`);
    await q.query(`CREATE TABLE "store_follows" (
      "userId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_store_follows" PRIMARY KEY ("userId", "vendorId"),
      CONSTRAINT "FK_store_follows_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_store_follows_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_store_follows_vendor" ON "store_follows" ("vendorId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "store_follows"`);
    await q.query(`DROP TABLE IF EXISTS "vendor_banners"`);
    await q.query(`DROP TABLE IF EXISTS "vendor_storefronts"`);
  }
}

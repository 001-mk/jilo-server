import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Marketplace operations: stock movement log (trigger), seller KYC documents, local delivery
 * (delivery type, seller pincodes, delivery partners), COD remittance tracking, featured stores,
 * site settings / maintenance mode, CMS pages, newsletter, and the permissions + roles for them.
 */
export class MarketplaceOperations1791770000000 implements MigrationInterface {
  name = 'MarketplaceOperations1791770000000';

  public async up(q: QueryRunner): Promise<void> {
    // ---------- stock movements: every change to product_variants.stock, tagged by the app ----------
    await q.query(`CREATE TABLE "stock_movements" (
      "id" bigserial NOT NULL,
      "variantId" uuid NOT NULL,
      "productId" uuid NOT NULL,
      "vendorId" uuid NOT NULL,
      "change" integer NOT NULL,
      "balance" integer NOT NULL,
      "reason" character varying(20) NOT NULL DEFAULT 'edit',
      "ref" character varying(120),
      "actorId" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_stock_movements" PRIMARY KEY ("id")
    )`);
    await q.query(`CREATE INDEX "IDX_stock_movements_variant" ON "stock_movements" ("variantId", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_stock_movements_vendor" ON "stock_movements" ("vendorId", "createdAt")`);
    await q.query(`CREATE OR REPLACE FUNCTION log_stock_movement() RETURNS trigger AS $$
      DECLARE
        reason text := NULLIF(current_setting('app.stock_reason', true), '');
        ref text := NULLIF(current_setting('app.stock_ref', true), '');
        actor text := NULLIF(current_setting('app.actor_id', true), '');
      BEGIN
        IF TG_OP = 'INSERT' THEN
          IF NEW.stock <> 0 THEN
            INSERT INTO stock_movements ("variantId", "productId", "vendorId", change, balance, reason, ref, "actorId")
            VALUES (NEW.id, NEW."productId", NEW."vendorId", NEW.stock, NEW.stock, COALESCE(reason, 'created'), ref, actor::uuid);
          END IF;
        ELSIF NEW.stock IS DISTINCT FROM OLD.stock THEN
          INSERT INTO stock_movements ("variantId", "productId", "vendorId", change, balance, reason, ref, "actorId")
          VALUES (NEW.id, NEW."productId", NEW."vendorId", NEW.stock - OLD.stock, NEW.stock, COALESCE(reason, 'edit'), ref, actor::uuid);
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`);
    await q.query(
      `CREATE TRIGGER "TRG_product_variants_stock" AFTER INSERT OR UPDATE OF stock ON "product_variants" FOR EACH ROW EXECUTE FUNCTION log_stock_movement()`,
    );
    // Opening balance so every variant's history starts from a known number.
    await q.query(`INSERT INTO stock_movements ("variantId", "productId", "vendorId", change, balance, reason)
      SELECT id, "productId", "vendorId", stock, stock, 'opening' FROM product_variants`);

    // ---------- seller KYC ----------
    await q.query(`CREATE TABLE "vendor_documents" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "type" character varying(30) NOT NULL,
      "fileKey" character varying(300) NOT NULL,
      "fileName" character varying(200) NOT NULL,
      "contentType" character varying(60) NOT NULL,
      "size" integer NOT NULL,
      "status" character varying(12) NOT NULL DEFAULT 'pending',
      "note" character varying(500),
      "reviewedById" uuid,
      "reviewedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_documents" PRIMARY KEY ("id"),
      CONSTRAINT "FK_vendor_documents_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_vendor_documents_vendor" ON "vendor_documents" ("vendorId", "createdAt")`);
    await q.query(`ALTER TABLE "vendors"
      ADD COLUMN "kycStatus" character varying(14) NOT NULL DEFAULT 'not_submitted',
      ADD COLUMN "kycNote" character varying(500),
      ADD COLUMN "kycReviewedAt" TIMESTAMP WITH TIME ZONE,
      ADD COLUMN "isFeatured" boolean NOT NULL DEFAULT false,
      ADD COLUMN "featuredPosition" integer NOT NULL DEFAULT 0,
      ADD COLUMN "localDeliveryEnabled" boolean NOT NULL DEFAULT false,
      ADD COLUMN "localPincodes" text array NOT NULL DEFAULT '{}'`);
    await q.query(
      `CREATE INDEX "IDX_vendors_featured" ON "vendors" ("isFeatured", "featuredPosition") WHERE "isFeatured"`,
    );

    // ---------- local delivery ----------
    await q.query(`ALTER TABLE "products" ADD COLUMN "deliveryType" character varying(10) NOT NULL DEFAULT 'standard'`);
    await q.query(`CREATE TABLE "delivery_partners" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid,
      "name" character varying(80) NOT NULL,
      "phone" character varying(20) NOT NULL,
      "vehicle" character varying(40),
      "area" character varying(120),
      "isActive" boolean NOT NULL DEFAULT true,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_delivery_partners" PRIMARY KEY ("id"),
      CONSTRAINT "FK_delivery_partners_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_delivery_partners_vendor" ON "delivery_partners" ("vendorId")`);
    await q.query(`ALTER TABLE "vendor_orders"
      ADD COLUMN "deliveryMode" character varying(10) NOT NULL DEFAULT 'courier',
      ADD COLUMN "deliveryPartnerId" uuid,
      ADD COLUMN "codRemittedAt" TIMESTAMP WITH TIME ZONE,
      ADD COLUMN "codRemittanceRef" character varying(120),
      ADD CONSTRAINT "FK_vendor_orders_delivery_partner" FOREIGN KEY ("deliveryPartnerId") REFERENCES "delivery_partners"("id") ON DELETE SET NULL`);
    await q.query(
      `CREATE INDEX "IDX_vendor_orders_delivery_mode" ON "vendor_orders" ("deliveryMode", "status") WHERE "deliveryMode" = 'local'`,
    );

    // ---------- site settings, pages, newsletter ----------
    await q.query(`CREATE TABLE "site_settings" (
      "key" character varying(40) NOT NULL,
      "value" jsonb NOT NULL,
      "updatedById" uuid,
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_site_settings" PRIMARY KEY ("key")
    )`);
    await q.query(`CREATE TABLE "cms_pages" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "slug" character varying(80) NOT NULL,
      "title" character varying(120) NOT NULL,
      "body" text NOT NULL DEFAULT '',
      "seoTitle" character varying(70),
      "seoDescription" character varying(170),
      "isPublished" boolean NOT NULL DEFAULT false,
      "showInFooter" boolean NOT NULL DEFAULT true,
      "position" integer NOT NULL DEFAULT 0,
      "updatedById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_cms_pages" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_cms_pages_slug" UNIQUE ("slug")
    )`);
    // Drafts for the standard pages: the legal text is the business's to write, so nothing is published.
    const pages: [string, string][] = [
      ['about-us', 'About us'],
      ['contact-us', 'Contact us'],
      ['faq', 'Frequently asked questions'],
      ['privacy-policy', 'Privacy policy'],
      ['terms-and-conditions', 'Terms and conditions'],
      ['return-policy', 'Return and refund policy'],
      ['shipping-policy', 'Shipping and delivery policy'],
      ['seller-policy', 'Seller policy'],
    ];
    for (const [i, [slug, title]] of pages.entries()) {
      await q.query(
        `INSERT INTO "cms_pages" (slug, title, position) VALUES ($1, $2, $3) ON CONFLICT (slug) DO NOTHING`,
        [slug, title, i],
      );
    }
    await q.query(`CREATE TABLE "newsletter_subscribers" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "email" character varying(254) NOT NULL,
      "status" character varying(14) NOT NULL DEFAULT 'subscribed',
      "source" character varying(30) NOT NULL DEFAULT 'footer',
      "token" character varying(64) NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "unsubscribedAt" TIMESTAMP WITH TIME ZONE,
      CONSTRAINT "PK_newsletter_subscribers" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_newsletter_email" UNIQUE ("email"),
      CONSTRAINT "UQ_newsletter_token" UNIQUE ("token")
    )`);

    // ---------- permissions & roles ----------
    const grant = (roleId: string, perms: string[]) =>
      q.query(
        `UPDATE staff_roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || $2::text[])) WHERE id = $1`,
        [roleId, perms],
      );
    const NEW = [
      'inventory.view',
      'inventory.manage',
      'payments.view',
      'payments.manage',
      'reports.export',
      'delivery.manage',
      'vendors.kyc',
      'settings.manage',
    ];
    await grant('00000000-0000-4000-a000-000000000002', NEW); // Admin
    await grant('00000000-0000-4000-a000-000000000003', ['payments.view']); // Support: can check whether a payment went through
    await grant('00000000-0000-4000-a000-000000000004', ['payments.view', 'payments.manage', 'reports.export']); // Finance
    await grant('00000000-0000-4000-a000-000000000005', [
      'inventory.view',
      'inventory.manage',
      'vendors.kyc',
      'reports.export',
    ]); // Catalog
    await grant('00000000-0000-4000-a000-000000000006', ['settings.manage', 'reports.export']); // Marketing: pages, newsletter, featured stores
    const roles: [string, string, string, string[]][] = [
      [
        '00000000-0000-4000-a000-000000000007',
        'Order manager',
        'Orders, delivery, returns and stock',
        [
          'dashboard.view',
          'analytics.view',
          'orders.view',
          'orders.manage',
          'returns.view',
          'returns.decide',
          'customers.view',
          'inventory.view',
          'delivery.manage',
          'payments.view',
          'reports.export',
        ],
      ],
      [
        '00000000-0000-4000-a000-000000000008',
        'Vendor manager',
        'Seller onboarding, KYC and seller performance',
        [
          'dashboard.view',
          'analytics.view',
          'vendors.view',
          'vendors.manage',
          'vendors.kyc',
          'products.view',
          'inventory.view',
          'reports.export',
        ],
      ],
    ];
    for (const [id, name, description, permissions] of roles) {
      await q.query(
        `INSERT INTO "staff_roles" (id, name, description, permissions, "isSystem") VALUES ($1, $2, $3, $4, true) ON CONFLICT (id) DO NOTHING`,
        [id, name, description, permissions],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    const NEW = [
      'inventory.view',
      'inventory.manage',
      'payments.view',
      'payments.manage',
      'reports.export',
      'delivery.manage',
      'vendors.kyc',
      'settings.manage',
    ];
    await q.query(
      `UPDATE users SET "staffRoleId" = '00000000-0000-4000-a000-000000000002' WHERE "staffRoleId" IN ('00000000-0000-4000-a000-000000000007', '00000000-0000-4000-a000-000000000008')`,
    );
    await q.query(
      `DELETE FROM "staff_roles" WHERE id IN ('00000000-0000-4000-a000-000000000007', '00000000-0000-4000-a000-000000000008')`,
    );
    await q.query(
      `UPDATE staff_roles SET permissions = ARRAY(SELECT unnest(permissions) EXCEPT SELECT unnest($1::text[]))`,
      [NEW],
    );
    await q.query(`DROP TABLE IF EXISTS "newsletter_subscribers"`);
    await q.query(`DROP TABLE IF EXISTS "cms_pages"`);
    await q.query(`DROP TABLE IF EXISTS "site_settings"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_vendor_orders_delivery_mode"`);
    await q.query(`ALTER TABLE "vendor_orders" DROP CONSTRAINT IF EXISTS "FK_vendor_orders_delivery_partner"`);
    await q.query(
      `ALTER TABLE "vendor_orders" DROP COLUMN IF EXISTS "codRemittanceRef", DROP COLUMN IF EXISTS "codRemittedAt", DROP COLUMN IF EXISTS "deliveryPartnerId", DROP COLUMN IF EXISTS "deliveryMode"`,
    );
    await q.query(`DROP TABLE IF EXISTS "delivery_partners"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "deliveryType"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_vendors_featured"`);
    await q.query(
      `ALTER TABLE "vendors" DROP COLUMN IF EXISTS "localPincodes", DROP COLUMN IF EXISTS "localDeliveryEnabled", DROP COLUMN IF EXISTS "featuredPosition", DROP COLUMN IF EXISTS "isFeatured", DROP COLUMN IF EXISTS "kycReviewedAt", DROP COLUMN IF EXISTS "kycNote", DROP COLUMN IF EXISTS "kycStatus"`,
    );
    await q.query(`DROP TABLE IF EXISTS "vendor_documents"`);
    await q.query(`DROP TRIGGER IF EXISTS "TRG_product_variants_stock" ON "product_variants"`);
    await q.query(`DROP FUNCTION IF EXISTS log_stock_movement()`);
    await q.query(`DROP TABLE IF EXISTS "stock_movements"`);
  }
}

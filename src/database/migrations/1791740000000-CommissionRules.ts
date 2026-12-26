import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYSTEM_ROLES } from '../../common/permissions.js';

/**
 * Commission & markup rules (product > vendor > category > global), the seller's own price on every
 * variant, and a commission snapshot on every order line. Nothing changes for customers or sellers on
 * deploy: the global rule is today's percentage commission and each seller keeps their current rate.
 */
export class CommissionRules1791740000000 implements MigrationInterface {
  name = 'CommissionRules1791740000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "commission_rules" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "scope" character varying(10) NOT NULL,
      "scopeId" uuid,
      "mode" character varying(10) NOT NULL,
      "type" character varying(10) NOT NULL,
      "rate" numeric(5,2) NOT NULL DEFAULT 0,
      "fixedAmount" bigint NOT NULL DEFAULT 0,
      "isActive" boolean NOT NULL DEFAULT true,
      "note" character varying(200) NOT NULL DEFAULT '',
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_commission_rules" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_commission_rules_scope" CHECK ("scope" IN ('global', 'category', 'vendor', 'product')),
      CONSTRAINT "CHK_commission_rules_mode" CHECK ("mode" IN ('commission', 'markup')),
      CONSTRAINT "CHK_commission_rules_type" CHECK ("type" IN ('percentage', 'fixed', 'hybrid')),
      CONSTRAINT "CHK_commission_rules_target" CHECK (("scope" = 'global') = ("scopeId" IS NULL)),
      CONSTRAINT "CHK_commission_rules_values" CHECK ("rate" >= 0 AND "rate" <= 100 AND "fixedAmount" >= 0)
    )`);
    // One rule per target (and a single global rule).
    await q.query(
      `CREATE UNIQUE INDEX "UQ_commission_rules_target" ON "commission_rules" ("scope", (COALESCE("scopeId", '00000000-0000-0000-0000-000000000000'::uuid)))`,
    );

    const defaultRate = Number(process.env.DEFAULT_COMMISSION_RATE ?? 10);
    await q.query(
      `INSERT INTO "commission_rules" (scope, mode, type, rate, note) VALUES ('global', 'commission', 'percentage', $1, 'Default commission')`,
      [defaultRate],
    );
    await q.query(
      `INSERT INTO "commission_rules" (scope, "scopeId", mode, type, rate, note)
       SELECT 'vendor', id, 'commission', 'percentage', "commissionRate", 'Migrated seller rate' FROM vendors WHERE "commissionRate" <> $1`,
      [defaultRate],
    );

    await q.query(`ALTER TABLE "product_variants" ADD COLUMN "vendorPrice" bigint`);
    await q.query(`UPDATE "product_variants" SET "vendorPrice" = price`);
    await q.query(`ALTER TABLE "product_variants" ALTER COLUMN "vendorPrice" SET NOT NULL`);

    await q.query(`ALTER TABLE "order_items" ADD COLUMN "vendorUnitPrice" bigint NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "order_items" ADD COLUMN "commissionAmount" bigint NOT NULL DEFAULT 0`);
    await q.query(`ALTER TABLE "order_items" ADD COLUMN "commission" jsonb`);
    await q.query(`UPDATE "order_items" SET "vendorUnitPrice" = "unitPrice"`);

    for (const id of [SYSTEM_ROLES.superAdmin.id, SYSTEM_ROLES.admin.id, SYSTEM_ROLES.finance.id]) {
      await q.query(
        `UPDATE "staff_roles" SET permissions = array_append(permissions, 'commission.manage') WHERE id = $1 AND NOT ('commission.manage' = ANY(permissions))`,
        [id],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`UPDATE "staff_roles" SET permissions = array_remove(permissions, 'commission.manage')`);
    // Customers keep paying what they pay now; only the rule history is dropped.
    await q.query(`ALTER TABLE "order_items" DROP COLUMN IF EXISTS "commission"`);
    await q.query(`ALTER TABLE "order_items" DROP COLUMN IF EXISTS "commissionAmount"`);
    await q.query(`ALTER TABLE "order_items" DROP COLUMN IF EXISTS "vendorUnitPrice"`);
    await q.query(`ALTER TABLE "product_variants" DROP COLUMN IF EXISTS "vendorPrice"`);
    await q.query(`DROP TABLE IF EXISTS "commission_rules"`);
  }
}

import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Product-page merchandising: "Best deals" flag, seller-linked products, brand lookups,
 * and coupons that may be advertised to shoppers. All additive with safe defaults, so it
 * can run on a live database without touching existing rows' behaviour.
 */
export class ProductMerchandising1791700000000 implements MigrationInterface {
  name = 'ProductMerchandising1791700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "isBestDeal" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "linkedProductIds" uuid array NOT NULL DEFAULT '{}'`,
    );
    await queryRunner.query(`ALTER TABLE "coupons" ADD COLUMN IF NOT EXISTS "isPublic" boolean NOT NULL DEFAULT false`);
    // "More from this brand" and the brand filter compare case-insensitively on live products.
    await queryRunner.query(
      `CREATE INDEX IF NOT EXISTS "IDX_products_brand_lower" ON "products" (LOWER("brand")) WHERE "status" = 'active' AND "brand" IS NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS "public"."IDX_products_brand_lower"`);
    await queryRunner.query(`ALTER TABLE "coupons" DROP COLUMN IF EXISTS "isPublic"`);
    await queryRunner.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "linkedProductIds"`);
    await queryRunner.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "isBestDeal"`);
  }
}

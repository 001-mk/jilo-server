import { MigrationInterface, QueryRunner } from 'typeorm';

/** Seller-chosen categories for the shop's own navigation menu (empty = the shop's biggest categories). */
export class ShopMenu1791920000000 implements MigrationInterface {
  name = 'ShopMenu1791920000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "vendor_storefronts" ADD COLUMN IF NOT EXISTS "menuCategoryIds" uuid array NOT NULL DEFAULT '{}'`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "vendor_storefronts" DROP COLUMN IF EXISTS "menuCategoryIds"`);
  }
}

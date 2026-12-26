import { MigrationInterface, QueryRunner } from 'typeorm';

/** Optional image per variant (e.g. the black shirt for "Black / M"), picked from the product gallery. */
export class VariantImages1791950000000 implements MigrationInterface {
  name = 'VariantImages1791950000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "product_variants" ADD COLUMN IF NOT EXISTS "imageUrl" character varying(512)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "product_variants" DROP COLUMN IF EXISTS "imageUrl"`);
  }
}

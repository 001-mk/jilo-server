import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Indexes TypeORM cannot declare on entities (they are marked `synchronize: false` there):
 * - GIN index on products.searchVector for full-text product search.
 * - Partial index for the common storefront listing (active products only).
 */
export class ProductSearchIndexes1791633536511 implements MigrationInterface {
  name = 'ProductSearchIndexes1791633536511';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX "IDX_products_search" ON "products" USING GIN ("searchVector")`);
    await queryRunner.query(
      `CREATE INDEX "IDX_products_active_listing" ON "products" ("createdAt" DESC) WHERE "status" = 'active'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_products_active_listing"`);
    await queryRunner.query(`DROP INDEX "IDX_products_search"`);
  }
}

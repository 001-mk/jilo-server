import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Master product, additive: each seller's listing stays a product, and listings that are the same item
 * share a product group. Shoppers see every seller of the item, ranked, on each listing. Nothing existing
 * changes; a product with no group behaves exactly as before. One listing per seller per group.
 */
export class ProductGroups1791860000000 implements MigrationInterface {
  name = 'ProductGroups1791860000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "product_groups" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_product_groups" PRIMARY KEY ("id")
    )`);
    await q.query(`ALTER TABLE "products" ADD COLUMN "groupId" uuid`);
    await q.query(
      `ALTER TABLE "products" ADD CONSTRAINT "FK_products_group" FOREIGN KEY ("groupId") REFERENCES "product_groups"("id") ON DELETE SET NULL`,
    );
    await q.query(`CREATE INDEX "IDX_products_group" ON "products" ("groupId") WHERE "groupId" IS NOT NULL`);
    await q.query(
      `CREATE UNIQUE INDEX "UQ_products_group_vendor" ON "products" ("groupId", "vendorId") WHERE "groupId" IS NOT NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP INDEX "UQ_products_group_vendor"`);
    await q.query(`DROP INDEX "IDX_products_group"`);
    await q.query(`ALTER TABLE "products" DROP CONSTRAINT "FK_products_group"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN "groupId"`);
    await q.query(`DROP TABLE "product_groups"`);
  }
}

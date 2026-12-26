import { MigrationInterface, QueryRunner } from 'typeorm';

/** Banner subtitle and button text, for homepage banner sections that show text on the image. */
export class BannerText1791940000000 implements MigrationInterface {
  name = 'BannerText1791940000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "banners" ADD COLUMN IF NOT EXISTS "subtitle" character varying(200)`);
    await q.query(`ALTER TABLE "banners" ADD COLUMN IF NOT EXISTS "ctaLabel" character varying(30)`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "banners" DROP COLUMN IF EXISTS "ctaLabel"`);
    await q.query(`ALTER TABLE "banners" DROP COLUMN IF EXISTS "subtitle"`);
  }
}

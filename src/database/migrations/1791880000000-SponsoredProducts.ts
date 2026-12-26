import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Sponsored products: sellers promote their own listings with a cost-per-click bid and a daily budget.
 * Impressions and clicks are counted per campaign per day; each day's spend is posted once to the
 * seller's ledger as an `advertising` debit (marketplace income).
 */
export class SponsoredProducts1791880000000 implements MigrationInterface {
  name = 'SponsoredProducts1791880000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TYPE "public"."vendor_ledger_entries_type_enum" ADD VALUE IF NOT EXISTS 'advertising'`);

    await q.query(`CREATE TABLE "ad_campaigns" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "productId" uuid NOT NULL,
      "name" character varying(120) NOT NULL,
      "bidPerClick" bigint NOT NULL,
      "dailyBudget" bigint NOT NULL,
      "startsAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "endsAt" TIMESTAMP WITH TIME ZONE,
      "status" character varying(10) NOT NULL DEFAULT 'active',
      "staffNote" character varying(300),
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_ad_campaigns" PRIMARY KEY ("id"),
      CONSTRAINT "FK_ad_campaigns_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_ad_campaigns_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE,
      CONSTRAINT "CHK_ad_campaigns_status" CHECK ("status" IN ('active', 'paused', 'ended', 'blocked')),
      CONSTRAINT "CHK_ad_campaigns_money" CHECK ("bidPerClick" > 0 AND "dailyBudget" >= "bidPerClick"),
      CONSTRAINT "CHK_ad_campaigns_window" CHECK ("endsAt" IS NULL OR "endsAt" > "startsAt")
    )`);
    await q.query(`CREATE INDEX "IDX_ad_campaigns_serving" ON "ad_campaigns" ("status", "bidPerClick") WHERE "status" = 'active'`);
    await q.query(`CREATE INDEX "IDX_ad_campaigns_vendor" ON "ad_campaigns" ("vendorId", "createdAt")`);

    await q.query(`CREATE TABLE "ad_daily_stats" (
      "campaignId" uuid NOT NULL,
      "day" date NOT NULL,
      "impressions" integer NOT NULL DEFAULT 0,
      "clicks" integer NOT NULL DEFAULT 0,
      "spend" bigint NOT NULL DEFAULT 0,
      "postedAt" TIMESTAMP WITH TIME ZONE,
      CONSTRAINT "PK_ad_daily_stats" PRIMARY KEY ("campaignId", "day"),
      CONSTRAINT "FK_ad_daily_stats_campaign" FOREIGN KEY ("campaignId") REFERENCES "ad_campaigns"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_ad_daily_stats_unposted" ON "ad_daily_stats" ("day") WHERE "postedAt" IS NULL AND "spend" > 0`);

    // One charged click per visitor per campaign per day (repeat clicks are free).
    await q.query(`CREATE TABLE "ad_clicks" (
      "campaignId" uuid NOT NULL,
      "day" date NOT NULL,
      "visitor" character varying(64) NOT NULL,
      "charged" bigint NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_ad_clicks" PRIMARY KEY ("campaignId", "day", "visitor"),
      CONSTRAINT "FK_ad_clicks_campaign" FOREIGN KEY ("campaignId") REFERENCES "ad_campaigns"("id") ON DELETE CASCADE
    )`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // The 'advertising' ledger type stays (Postgres can't drop enum values; posted entries remain valid).
    await q.query(`DROP TABLE "ad_clicks"`);
    await q.query(`DROP TABLE "ad_daily_stats"`);
    await q.query(`DROP TABLE "ad_campaigns"`);
  }
}

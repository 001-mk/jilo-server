import { MigrationInterface, QueryRunner } from 'typeorm';

/** AI moderation flags, weekly seller insights, loyalty points and referrals. Additive only. */
export class AiLoyaltyInsights1791720000000 implements MigrationInterface {
  name = 'AiLoyaltyInsights1791720000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "ai_moderation_flags" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "entityType" character varying(12) NOT NULL,
      "entityId" uuid NOT NULL,
      "verdict" character varying(8) NOT NULL,
      "categories" jsonb NOT NULL DEFAULT '[]',
      "reason" character varying(500) NOT NULL DEFAULT '',
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "resolvedAt" TIMESTAMP WITH TIME ZONE,
      "resolution" character varying(10),
      "resolvedById" uuid,
      CONSTRAINT "PK_ai_moderation_flags" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_ai_moderation_flags_entity" UNIQUE ("entityType", "entityId")
    )`);
    await q.query(
      `CREATE INDEX "IDX_ai_moderation_flags_open" ON "ai_moderation_flags" ("createdAt") WHERE "verdict" <> 'ok' AND "resolvedAt" IS NULL`,
    );

    await q.query(`CREATE TABLE "seller_insights" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "data" jsonb NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_seller_insights" PRIMARY KEY ("id"),
      CONSTRAINT "FK_seller_insights_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_seller_insights_vendor" ON "seller_insights" ("vendorId", "createdAt")`);

    await q.query(`CREATE TABLE "loyalty_entries" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "userId" uuid NOT NULL,
      "type" character varying(20) NOT NULL,
      "points" integer NOT NULL,
      "ref" character varying(80) NOT NULL,
      "note" character varying(200) NOT NULL DEFAULT '',
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_loyalty_entries" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_loyalty_entries_posting" UNIQUE ("userId", "type", "ref"),
      CONSTRAINT "FK_loyalty_entries_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_loyalty_entries_user" ON "loyalty_entries" ("userId", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_loyalty_entries_ref" ON "loyalty_entries" ("type", "ref")`);

    await q.query(`CREATE TABLE "referral_codes" (
      "userId" uuid NOT NULL,
      "code" character varying(12) NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_referral_codes" PRIMARY KEY ("userId"),
      CONSTRAINT "UQ_referral_codes_code" UNIQUE ("code"),
      CONSTRAINT "FK_referral_codes_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE TABLE "referrals" (
      "refereeId" uuid NOT NULL,
      "referrerId" uuid NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "rewardedAt" TIMESTAMP WITH TIME ZONE,
      CONSTRAINT "PK_referrals" PRIMARY KEY ("refereeId"),
      CONSTRAINT "FK_referrals_referee" FOREIGN KEY ("refereeId") REFERENCES "users"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_referrals_referrer" FOREIGN KEY ("referrerId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_referrals_referrer" ON "referrals" ("referrerId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "referrals"`);
    await q.query(`DROP TABLE IF EXISTS "referral_codes"`);
    await q.query(`DROP TABLE IF EXISTS "loyalty_entries"`);
    await q.query(`DROP TABLE IF EXISTS "seller_insights"`);
    await q.query(`DROP TABLE IF EXISTS "ai_moderation_flags"`);
  }
}

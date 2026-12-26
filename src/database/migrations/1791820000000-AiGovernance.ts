import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI governance: one row per call to the AI provider (feature, model, tokens, cost, latency, outcome)
 * so staff can see usage and cost, and enforce a monthly budget. Feature flags live in site_settings
 * under the key "features" (no schema change needed).
 */
export class AiGovernance1791820000000 implements MigrationInterface {
  name = 'AiGovernance1791820000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "ai_usage_logs" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "feature" character varying(40) NOT NULL,
      "model" character varying(60) NOT NULL,
      "status" character varying(16) NOT NULL,
      "inputTokens" integer NOT NULL DEFAULT 0,
      "outputTokens" integer NOT NULL DEFAULT 0,
      "cacheReadTokens" integer NOT NULL DEFAULT 0,
      "cacheWriteTokens" integer NOT NULL DEFAULT 0,
      "costMicros" bigint NOT NULL DEFAULT 0,
      "latencyMs" integer NOT NULL DEFAULT 0,
      "iterations" smallint NOT NULL DEFAULT 1,
      "error" character varying(300),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_ai_usage_logs" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_ai_usage_status" CHECK ("status" IN ('ok', 'refused', 'error', 'blocked'))
    )`);
    await q.query(`CREATE INDEX "IDX_ai_usage_created" ON "ai_usage_logs" ("createdAt")`);
    await q.query(`CREATE INDEX "IDX_ai_usage_feature_created" ON "ai_usage_logs" ("feature", "createdAt")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "ai_usage_logs"`);
  }
}

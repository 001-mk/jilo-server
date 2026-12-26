import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AI prompt management: staff add versioned "additional instructions" per AI feature (the built-in rules,
 * including the prompt-injection and no-fabrication rules, can't be removed). Recommendation analytics:
 * views and clicks per storefront recommendation surface per day.
 */
export class AiPromptsAndRecs1791890000000 implements MigrationInterface {
  name = 'AiPromptsAndRecs1791890000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "ai_prompt_versions" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "feature" character varying(40) NOT NULL,
      "version" integer NOT NULL,
      "instructions" text NOT NULL,
      "note" character varying(200),
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_ai_prompt_versions" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_ai_prompt_versions" UNIQUE ("feature", "version"),
      CONSTRAINT "CHK_ai_prompt_length" CHECK (length("instructions") <= 2000)
    )`);

    await q.query(`CREATE TABLE "rec_daily_stats" (
      "surface" character varying(30) NOT NULL,
      "day" date NOT NULL,
      "views" integer NOT NULL DEFAULT 0,
      "clicks" integer NOT NULL DEFAULT 0,
      CONSTRAINT "PK_rec_daily_stats" PRIMARY KEY ("surface", "day")
    )`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "rec_daily_stats"`);
    await q.query(`DROP TABLE "ai_prompt_versions"`);
  }
}

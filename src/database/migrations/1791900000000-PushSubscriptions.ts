import { MigrationInterface, QueryRunner } from 'typeorm';

/** Browser push subscriptions (Web Push / VAPID), one row per browser a user turned notifications on in. */
export class PushSubscriptions1791900000000 implements MigrationInterface {
  name = 'PushSubscriptions1791900000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "push_subscriptions" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "userId" uuid NOT NULL,
      "endpoint" character varying(1000) NOT NULL,
      "p256dh" character varying(200) NOT NULL,
      "auth" character varying(100) NOT NULL,
      "userAgent" character varying(300),
      "failures" smallint NOT NULL DEFAULT 0,
      "lastSentAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_push_subscriptions" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_push_subscriptions_endpoint" UNIQUE ("endpoint"),
      CONSTRAINT "FK_push_subscriptions_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_push_subscriptions_user" ON "push_subscriptions" ("userId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "push_subscriptions"`);
  }
}

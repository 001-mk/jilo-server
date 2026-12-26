import { MigrationInterface, QueryRunner } from 'typeorm';

export class EmailSuppressions1791656493884 implements MigrationInterface {
  name = 'EmailSuppressions1791656493884';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."email_suppressions_reason_enum" AS ENUM('bounced', 'complained', 'manual')`,
    );
    await queryRunner.query(
      `CREATE TABLE "email_suppressions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "email" character varying(254) NOT NULL, "reason" "public"."email_suppressions_reason_enum" NOT NULL, "detail" character varying(300), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_7cbfac84982223bb8abd0d32845" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_3ed491e8d519ee5f72bf09fc69" ON "email_suppressions"  ("email") `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_3ed491e8d519ee5f72bf09fc69"`);
    await queryRunner.query(`DROP TABLE "email_suppressions"`);
    await queryRunner.query(`DROP TYPE "public"."email_suppressions_reason_enum"`);
  }
}

import { MigrationInterface, QueryRunner } from 'typeorm';

/** Operating expenses entered by finance staff, so the dashboard can show net profit, not only margin. */
export class OperatingExpenses1791840000000 implements MigrationInterface {
  name = 'OperatingExpenses1791840000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "operating_expenses" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "category" character varying(30) NOT NULL,
      "description" character varying(300) NOT NULL,
      "payee" character varying(120),
      "reference" character varying(120),
      "amount" bigint NOT NULL,
      "gstAmount" bigint NOT NULL DEFAULT 0,
      "incurredOn" date NOT NULL,
      "createdById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "deletedAt" TIMESTAMP WITH TIME ZONE,
      "deletedById" uuid,
      CONSTRAINT "PK_operating_expenses" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_operating_expenses_amount" CHECK ("amount" > 0 AND "gstAmount" >= 0)
    )`);
    await q.query(
      `CREATE INDEX "IDX_operating_expenses_incurred" ON "operating_expenses" ("incurredOn") WHERE "deletedAt" IS NULL`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "operating_expenses"`);
  }
}

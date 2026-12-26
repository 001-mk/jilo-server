import { MigrationInterface, QueryRunner } from 'typeorm';

/** One row per backup attempt (node dist/database/backup.js or the nightly job), shown in System health. */
export class BackupRuns1791910000000 implements MigrationInterface {
  name = 'BackupRuns1791910000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "backup_runs" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "status" character varying(10) NOT NULL,
      "target" character varying(10) NOT NULL,
      "key" character varying(300),
      "bytes" bigint,
      "sha256" character(64),
      "encrypted" boolean NOT NULL DEFAULT false,
      "pruned" integer NOT NULL DEFAULT 0,
      "durationMs" integer NOT NULL DEFAULT 0,
      "error" character varying(500),
      "startedAt" TIMESTAMP WITH TIME ZONE NOT NULL,
      "finishedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_backup_runs" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_backup_runs_status" CHECK ("status" IN ('ok', 'failed'))
    )`);
    await q.query(`CREATE INDEX "IDX_backup_runs_finished" ON "backup_runs" ("finishedAt")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE "backup_runs"`);
  }
}

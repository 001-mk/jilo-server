import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { loadBackupConfig, runBackup } from '../../database/backup-core.js';
import { recordIntegrationFailure } from '../trust/integration-monitor.js';

/** Arbitrary constant: the advisory lock that lets only one API instance back up at a time. */
const LOCK = 7_791_910;

/**
 * Nightly independent backup at 02:00 IST, when BACKUP_SCHEDULE=on. The image includes pg_dump; on other
 * hosts run `node dist/database/backup.js` from cron instead. Failures appear in System health.
 */
@Injectable()
export class BackupJob {
  private readonly logger = new Logger(BackupJob.name);

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  @Cron('0 30 20 * * *', { name: 'database-backup', timeZone: 'UTC' })
  async nightly(): Promise<void> {
    if (process.env.BACKUP_SCHEDULE !== 'on') return;
    const qr = this.dataSource.createQueryRunner();
    await qr.connect();
    try {
      const [{ locked }] = (await qr.query(`SELECT pg_try_advisory_lock($1) AS locked`, [LOCK])) as { locked: boolean }[];
      if (!locked) return; // another instance is on it
      try {
        const r = await runBackup(loadBackupConfig(process.env));
        this.logger.log(`Backup ok: ${r.key} (${r.bytes} bytes, ${r.pruned} old removed)`);
      } catch (err) {
        this.logger.error(`Backup failed: ${(err as Error).message}`);
        recordIntegrationFailure('backup', 'nightly', err, 'database');
      } finally {
        await qr.query(`SELECT pg_advisory_unlock($1)`, [LOCK]);
      }
    } finally {
      await qr.release();
    }
  }
}

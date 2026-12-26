/**
 * Take one database backup now:   node dist/database/backup.js
 * List backups:                   node dist/database/backup.js --list
 *
 * Settings (environment / .env): DATABASE_URL, BACKUP_TARGET (r2 | local), BACKUP_R2_BUCKET (a private
 * bucket, not the image bucket), R2_ACCOUNT_ID / R2_ACCESS_KEY_ID / R2_SECRET_ACCESS_KEY,
 * BACKUP_ENCRYPTION_KEY (required for r2; `openssl rand -base64 32`; store it somewhere safe OUTSIDE
 * this server, or the backups can't be restored), BACKUP_DIR (local), BACKUP_KEEP_DAILY (14),
 * BACKUP_KEEP_MONTHLY (12), PG_BIN_DIR (where pg_dump lives, if not on PATH).
 */
import { listBackups, loadBackupConfig, runBackup } from './backup-core.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: use the real environment.
}

const cfg = loadBackupConfig();
if (process.argv.includes('--list')) {
  for (const b of await listBackups(cfg)) console.log(`${b.date?.toISOString() ?? '?'}  ${b.key}`);
} else {
  const r = await runBackup(cfg);
  console.log(`Backup ok: ${r.key} (${(r.bytes / 1_048_576).toFixed(1)} MB, sha256 ${r.sha256.slice(0, 12)}…, ${r.encrypted ? 'encrypted' : 'NOT encrypted'}, ${r.pruned} old removed, ${r.durationMs} ms)`);
}

/**
 * Restore a backup into a database you name (create an empty one first):
 *   node dist/database/restore.js latest --target postgresql://user:pass@host:5432/mogo_restore
 *   node dist/database/restore.js backups/db/2026-11/20261128-203000Z-….dump.enc --target …
 *
 * Restoring over DATABASE_URL (the live database) is refused unless you add
 * --i-understand-this-overwrites-production. Safer: restore into a new database, check it
 * (row counts, a few orders), then point DATABASE_URL at it.
 */
import { loadBackupConfig, restoreBackup } from './backup-core.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: use the real environment.
}

const args = process.argv.slice(2);
const which = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--target');
const target = args[args.indexOf('--target') + 1];
if (!which || !args.includes('--target') || !target) {
  console.error('Usage: node dist/database/restore.js <latest|backup key> --target <postgres url> [--i-understand-this-overwrites-production]');
  process.exit(2);
}
const r = await restoreBackup(loadBackupConfig(), which, target, { force: args.includes('--i-understand-this-overwrites-production') });
console.log(`Restored ${r.key} (sha256 ${r.sha256.slice(0, 12)}…) into ${new URL(target).host}${new URL(target).pathname}`);

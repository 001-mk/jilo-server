/**
 * Independent database backups (in addition to the database host's own snapshots).
 *
 * backup:  pg_dump (custom format) → optional AES-256-GCM encryption → SHA-256 → R2 (a dedicated
 *          private bucket) or a local folder → retention pruning → a row in backup_runs.
 * restore: download → verify SHA-256 → decrypt → pg_restore into a database you name.
 *
 * Plain functions (no Nest), so the CLI scripts and the nightly job share them.
 */
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, open, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Transform, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';

const MAGIC = Buffer.from('MOGOBK1'); // encrypted file: MAGIC | 12-byte IV | ciphertext | 16-byte tag
const PREFIX = 'backups/db/';

export interface BackupConfig {
  databaseUrl: string;
  target: 'r2' | 'local';
  dir: string;
  r2: { accountId: string; accessKeyId: string; secretAccessKey: string; bucket: string };
  keepDaily: number;
  keepMonthly: number;
  encryptionKey: Buffer | null;
  pgBin: string;
}

export function loadBackupConfig(env: NodeJS.ProcessEnv = process.env): BackupConfig {
  const target = (env.BACKUP_TARGET ?? 'r2') as 'r2' | 'local';
  if (target !== 'r2' && target !== 'local') throw new Error('BACKUP_TARGET must be r2 or local');
  const keyB64 = env.BACKUP_ENCRYPTION_KEY ?? '';
  const encryptionKey = keyB64 ? Buffer.from(keyB64, 'base64') : null;
  if (encryptionKey && encryptionKey.length !== 32) throw new Error('BACKUP_ENCRYPTION_KEY must be 32 bytes, base64 encoded');
  const cfg: BackupConfig = {
    databaseUrl: env.DATABASE_URL ?? '',
    target,
    dir: env.BACKUP_DIR ?? './backups',
    r2: {
      accountId: env.R2_ACCOUNT_ID ?? '',
      accessKeyId: env.R2_ACCESS_KEY_ID ?? '',
      secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? '',
      // Deliberately not R2_BUCKET: the image bucket has a public domain.
      bucket: env.BACKUP_R2_BUCKET ?? '',
    },
    keepDaily: Number(env.BACKUP_KEEP_DAILY ?? 14),
    keepMonthly: Number(env.BACKUP_KEEP_MONTHLY ?? 12),
    encryptionKey,
    pgBin: env.PG_BIN_DIR ? `${env.PG_BIN_DIR.replace(/\/$/, '')}/` : '',
  };
  if (!cfg.databaseUrl) throw new Error('DATABASE_URL is not set');
  if (target === 'r2') {
    if (!cfg.r2.accountId || !cfg.r2.accessKeyId || !cfg.r2.secretAccessKey) throw new Error('R2 credentials are not set');
    if (!cfg.r2.bucket) throw new Error('Set BACKUP_R2_BUCKET to a private bucket with no public domain (not the image bucket)');
    if (!cfg.encryptionKey) throw new Error('Backups sent to R2 must be encrypted: set BACKUP_ENCRYPTION_KEY (openssl rand -base64 32)');
  }
  if (!Number.isInteger(cfg.keepDaily) || cfg.keepDaily < 1) throw new Error('BACKUP_KEEP_DAILY must be at least 1');
  return cfg;
}

// ---------- pure helpers (unit-tested) ----------

/** libpq (pg_dump) connection settings from a node-pg URL: password in the environment, node-only options dropped. */
export function libpqConnection(url: string): { url: string; password: string } {
  const u = new URL(url);
  const password = decodeURIComponent(u.password);
  u.password = '';
  for (const k of ['uselibpqcompat', 'ssl', 'rejectUnauthorized']) u.searchParams.delete(k);
  return { url: u.toString(), password };
}

/** Same database? Compares host, port and name (not credentials). */
export function sameDatabase(a: string, b: string): boolean {
  const x = new URL(a);
  const y = new URL(b);
  const port = (u: URL) => u.port || '5432';
  return x.hostname.toLowerCase() === y.hostname.toLowerCase() && port(x) === port(y) && x.pathname === y.pathname;
}

/** Object name: date-sorted, plus a random part so names can't be guessed. */
export function backupKey(now: Date, encrypted: boolean): string {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-'); // 20261128-203005
  return `${PREFIX}${now.toISOString().slice(0, 7)}/${stamp}Z-${randomBytes(8).toString('hex')}.${encrypted ? 'dump.enc' : 'dump'}`;
}

export function keyDate(key: string): Date | null {
  const m = /(\d{8})-(\d{6})Z-/.exec(key);
  if (!m) return null;
  const [d, t] = [m[1]!, m[2]!];
  return new Date(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}Z`);
}

/** Keep the newest `keepDaily` backups, plus the newest backup of each of the last `keepMonthly` months. */
export function planRetention(keys: string[], keepDaily: number, keepMonthly: number): string[] {
  const dated = keys.map((k) => ({ k, d: keyDate(k) })).filter((x): x is { k: string; d: Date } => x.d !== null).sort((a, b) => b.d.getTime() - a.d.getTime());
  const keep = new Set(dated.slice(0, keepDaily).map((x) => x.k));
  const months = new Set<string>();
  for (const x of dated) {
    const m = x.d.toISOString().slice(0, 7);
    if (months.has(m)) continue;
    if (months.size >= keepMonthly) break;
    months.add(m);
    keep.add(x.k);
  }
  return dated.filter((x) => !keep.has(x.k)).map((x) => x.k);
}

// ---------- storage ----------

function s3(cfg: BackupConfig) {
  return new S3Client({
    region: 'auto',
    endpoint: `https://${cfg.r2.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: cfg.r2.accessKeyId, secretAccessKey: cfg.r2.secretAccessKey },
  });
}

async function listKeys(cfg: BackupConfig): Promise<string[]> {
  if (cfg.target === 'local') {
    const root = join(cfg.dir, PREFIX);
    const months = await readdir(root).catch(() => [] as string[]);
    const out: string[] = [];
    for (const m of months) for (const f of await readdir(join(root, m)).catch(() => [] as string[])) if (/\.dump(\.enc)?$/.test(f)) out.push(`${PREFIX}${m}/${f}`);
    return out;
  }
  const client = s3(cfg);
  const out: string[] = [];
  let token: string | undefined;
  do {
    const r = await client.send(new ListObjectsV2Command({ Bucket: cfg.r2.bucket, Prefix: PREFIX, ContinuationToken: token }));
    for (const o of r.Contents ?? []) if (o.Key && /\.dump(\.enc)?$/.test(o.Key)) out.push(o.Key);
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return out;
}

async function put(cfg: BackupConfig, key: string, file: string, sha256: string, bytes: number) {
  if (cfg.target === 'local') {
    const dest = join(cfg.dir, key);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    await copyFile(file, dest);
    return;
  }
  await s3(cfg).send(
    new PutObjectCommand({ Bucket: cfg.r2.bucket, Key: key, Body: createReadStream(file), ContentLength: bytes, ContentType: 'application/octet-stream', Metadata: { sha256 } }),
  );
}

async function get(cfg: BackupConfig, key: string, file: string): Promise<string | undefined> {
  if (cfg.target === 'local') {
    await copyFile(join(cfg.dir, key), file);
    return undefined;
  }
  const r = await s3(cfg).send(new GetObjectCommand({ Bucket: cfg.r2.bucket, Key: key }));
  await pipeline(r.Body as Readable, createWriteStream(file, { mode: 0o600 }));
  return r.Metadata?.sha256;
}

async function remove(cfg: BackupConfig, key: string) {
  if (cfg.target === 'local') return unlink(join(cfg.dir, key)).catch(() => undefined);
  await s3(cfg).send(new DeleteObjectCommand({ Bucket: cfg.r2.bucket, Key: key }));
}

// ---------- processes ----------

/** Runs a PostgreSQL tool; stdout/stdin are files. Resolves only after the process exited 0 AND the output file is flushed. */
async function run(cmd: string, args: string[], password: string, io: { stdinFile?: string; stdoutFile?: string }): Promise<void> {
  const p = spawn(cmd, args, {
    env: { ...process.env, PGPASSWORD: password, PGCONNECT_TIMEOUT: '20' },
    stdio: [io.stdinFile ? 'pipe' : 'ignore', io.stdoutFile ? 'pipe' : 'ignore', 'pipe'],
  });
  let err = '';
  p.stderr!.on('data', (d: Buffer) => { err = (err + d.toString()).slice(-2000); });
  const exited = new Promise<void>((resolve, reject) => {
    p.on('error', (e) => reject(new Error(`${cmd} could not start: ${e.message}. Install the PostgreSQL client tools (same or newer major version than the server).`)));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}: ${err.trim().split('\n').slice(-3).join(' ')}`))));
  });
  const io2: Promise<unknown>[] = [exited];
  if (io.stdoutFile) io2.push(pipeline(p.stdout!, createWriteStream(io.stdoutFile, { mode: 0o600 })));
  if (io.stdinFile) io2.push(pipeline(createReadStream(io.stdinFile), p.stdin!).catch((e: Error) => { if (!/EPIPE/.test(e.message)) throw e; }));
  await Promise.all(io2);
}

/** MAGIC | IV | AES-256-GCM ciphertext | tag. */
async function encryptFile(src: string, dst: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  await writeFile(dst, Buffer.concat([MAGIC, iv]), { mode: 0o600 });
  await pipeline(createReadStream(src), cipher, createWriteStream(dst, { flags: 'a' }));
  await appendFile(dst, cipher.getAuthTag());
}

async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), new Transform({ transform(c, _e, cb) { h.update(c); cb(); } }));
  return h.digest('hex');
}

async function record(databaseUrl: string, row: Record<string, unknown>) {
  const client = new pg.Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    await client.query(
      `INSERT INTO backup_runs (status, target, key, bytes, sha256, encrypted, pruned, "durationMs", error, "startedAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [row.status, row.target, row.key ?? null, row.bytes ?? null, row.sha256 ?? null, row.encrypted ?? false, row.pruned ?? 0, row.durationMs, row.error ?? null, row.startedAt],
    );
  } catch {
    // Recording must never hide the backup result itself.
  } finally {
    await client.end().catch(() => undefined);
  }
}

// ---------- backup / restore ----------

export async function runBackup(cfg: BackupConfig, now = new Date()) {
  const started = Date.now();
  const tmp = await mkdtemp(join(tmpdir(), 'mogo-backup-'));
  const file = join(tmp, 'db.dump');
  const key = backupKey(now, Boolean(cfg.encryptionKey));
  try {
    const conn = libpqConnection(cfg.databaseUrl);
    const plain = join(tmp, 'plain.dump');
    await run(`${cfg.pgBin}pg_dump`, ['--format=custom', '--no-owner', '--no-privileges', '--compress=6', `--dbname=${conn.url}`], conn.password, { stdoutFile: plain });
    if (cfg.encryptionKey) {
      await encryptFile(plain, file, cfg.encryptionKey);
      await unlink(plain);
    } else {
      await rename(plain, file);
    }
    const { size } = await stat(file);
    if (size < 64) throw new Error('The dump is empty');
    const sha256 = await sha256File(file);
    await put(cfg, key, file, sha256, size);
    const toDelete = planRetention(await listKeys(cfg), cfg.keepDaily, cfg.keepMonthly).filter((k) => k !== key);
    for (const k of toDelete) await remove(cfg, k);
    const result = { status: 'ok', target: cfg.target, key, bytes: size, sha256, encrypted: Boolean(cfg.encryptionKey), pruned: toDelete.length, durationMs: Date.now() - started, startedAt: new Date(started) };
    await record(cfg.databaseUrl, result);
    return result;
  } catch (err) {
    await record(cfg.databaseUrl, { status: 'failed', target: cfg.target, key, durationMs: Date.now() - started, error: (err as Error).message.slice(0, 500), startedAt: new Date(started) });
    throw err;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export async function listBackups(cfg: BackupConfig) {
  return (await listKeys(cfg)).map((k) => ({ key: k, date: keyDate(k) })).sort((a, b) => (b.date?.getTime() ?? 0) - (a.date?.getTime() ?? 0));
}

/**
 * Restores a backup into `targetUrl`. pg_restore --clean drops and recreates every object it restores,
 * so restoring over the live database needs `force` (and should be a last resort: restore to a new
 * database, check it, then switch).
 */
export async function restoreBackup(cfg: BackupConfig, which: string, targetUrl: string, opts: { force?: boolean } = {}) {
  if (sameDatabase(targetUrl, cfg.databaseUrl) && !opts.force)
    throw new Error('Refusing to restore over DATABASE_URL (the live database). Restore into a new database, or pass --i-understand-this-overwrites-production.');
  const key = which === 'latest' ? (await listBackups(cfg))[0]?.key : which;
  if (!key) throw new Error('No backups found');
  const tmp = await mkdtemp(join(tmpdir(), 'mogo-restore-'));
  try {
    const raw = join(tmp, 'backup');
    const expected = await get(cfg, key, raw);
    const actual = await sha256File(raw);
    if (expected && expected !== actual) throw new Error(`Checksum mismatch for ${key}: the file is damaged`);
    let dump = raw;
    const fh = await open(raw, 'r');
    const head = Buffer.alloc(MAGIC.length + 12);
    await fh.read(head, 0, head.length, 0);
    const { size } = await fh.stat();
    if (head.subarray(0, MAGIC.length).equals(MAGIC)) {
      if (!cfg.encryptionKey) { await fh.close(); throw new Error('This backup is encrypted: set BACKUP_ENCRYPTION_KEY'); }
      const tag = Buffer.alloc(16);
      await fh.read(tag, 0, 16, size - 16);
      await fh.close();
      const decipher = createDecipheriv('aes-256-gcm', cfg.encryptionKey, head.subarray(MAGIC.length));
      decipher.setAuthTag(tag);
      dump = join(tmp, 'db.dump');
      await pipeline(createReadStream(raw, { start: head.length, end: size - 17 }), decipher, createWriteStream(dump, { mode: 0o600 }));
    } else {
      await fh.close();
    }
    const conn = libpqConnection(targetUrl);
    await run(`${cfg.pgBin}pg_restore`, ['--clean', '--if-exists', '--no-owner', '--no-privileges', '--exit-on-error', `--dbname=${conn.url}`], conn.password, { stdinFile: dump });
    return { key, sha256: actual };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

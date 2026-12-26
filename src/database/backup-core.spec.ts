import { describe, expect, it } from 'vitest';
import { backupKey, keyDate, libpqConnection, loadBackupConfig, planRetention, sameDatabase } from './backup-core.js';

describe('libpqConnection', () => {
  it('moves the password out of the URL and drops node-pg-only options', () => {
    const c = libpqConnection('postgresql://avnadmin:p%40ss@pg.example.com:21658/mogo-db?sslmode=require&uselibpqcompat=true');
    expect(c.password).toBe('p@ss');
    expect(c.url).not.toContain('p%40ss');
    expect(c.url).not.toContain('uselibpqcompat');
    expect(c.url).toContain('sslmode=require');
    expect(c.url).toContain('avnadmin@pg.example.com:21658/mogo-db');
  });
});

describe('sameDatabase', () => {
  it('compares host, port and database, not credentials', () => {
    expect(sameDatabase('postgresql://a:1@DB.example.com/x', 'postgresql://b:2@db.example.com:5432/x?sslmode=require')).toBe(true);
    expect(sameDatabase('postgresql://a@db.example.com/x', 'postgresql://a@db.example.com/x_restore')).toBe(false);
    expect(sameDatabase('postgresql://a@db.example.com:5433/x', 'postgresql://a@db.example.com/x')).toBe(false);
  });
});

describe('backup keys', () => {
  it('sort by date, carry the date, and are not guessable', () => {
    const now = new Date('2026-11-28T20:30:05.123Z');
    const a = backupKey(now, true);
    const b = backupKey(now, true);
    expect(a).toMatch(/^backups\/db\/2026-11\/20261128-203005Z-[0-9a-f]{16}\.dump\.enc$/);
    expect(a).not.toBe(b);
    expect(keyDate(a)?.toISOString()).toBe('2026-11-28T20:30:05.000Z');
    expect(backupKey(now, false).endsWith('.dump')).toBe(true);
  });
});

describe('planRetention', () => {
  const day = (iso: string) => backupKey(new Date(iso), true);

  it('keeps the newest N, plus the newest of each recent month, and deletes the rest', () => {
    const keys = [
      ...Array.from({ length: 20 }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, '0')}T20:30:00Z`)),
      day('2026-10-31T20:30:00Z'),
      day('2026-10-15T20:30:00Z'),
      day('2026-09-30T20:30:00Z'),
      day('2025-01-31T20:30:00Z'),
    ];
    const del = new Set(planRetention(keys, 14, 3));
    // Newest 14 November days stay (7th..20th).
    for (let d = 7; d <= 20; d++) expect(del.has(keys[d - 1]!)).toBe(false);
    // Newest of the last 3 months stay: Nov 20 (already kept), Oct 31, Sep 30.
    expect(del.has(keys[20]!)).toBe(false);
    expect(del.has(keys[22]!)).toBe(false);
    // Old ones go.
    expect(del.has(keys[0]!)).toBe(true);
    expect(del.has(keys[21]!)).toBe(true); // Oct 15: not the newest of October
    expect(del.has(keys[23]!)).toBe(true); // 2025: beyond the monthly window
  });

  it('never deletes when there are fewer backups than the daily window, and ignores foreign files', () => {
    expect(planRetention([day('2026-11-01T00:00:00Z'), 'backups/db/readme.txt'], 14, 12)).toEqual([]);
  });
});

describe('loadBackupConfig', () => {
  const base = { DATABASE_URL: 'postgresql://u:p@h/d', R2_ACCOUNT_ID: 'a', R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's' };
  it('refuses R2 without a dedicated bucket or without encryption', () => {
    expect(() => loadBackupConfig({ ...base, BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') })).toThrow(/BACKUP_R2_BUCKET/);
    expect(() => loadBackupConfig({ ...base, BACKUP_R2_BUCKET: 'mogo-backups' })).toThrow(/encrypted/);
    expect(() => loadBackupConfig({ ...base, BACKUP_R2_BUCKET: 'b', BACKUP_ENCRYPTION_KEY: 'short' })).toThrow(/32 bytes/);
    expect(loadBackupConfig({ ...base, BACKUP_R2_BUCKET: 'b', BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString('base64') }).target).toBe('r2');
  });
  it('allows an unencrypted local target (for a server you control)', () => {
    expect(loadBackupConfig({ DATABASE_URL: 'postgresql://u:p@h/d', BACKUP_TARGET: 'local' }).encryptionKey).toBeNull();
  });
});

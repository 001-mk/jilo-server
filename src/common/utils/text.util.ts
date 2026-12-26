import { randomBytes } from 'node:crypto';

/** `%term%` for SQL ILIKE with the LIKE wildcards in user input escaped. */
export const likeTerm = (value: string): string => `%${value.replace(/[\\%_]/g, '\\$&')}%`;

export function slugify(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

/** Slug with a short random suffix so concurrent creates never collide. */
export const uniqueSlug = (value: string): string => `${slugify(value) || 'item'}-${randomBytes(3).toString('hex')}`;

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

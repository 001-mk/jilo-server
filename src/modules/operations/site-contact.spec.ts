import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { describe, expect, it } from 'vitest';
import { ContactSettingsDto, SiteService } from './site.js';

/** In-memory stand-in for the site_settings table. */
const fakeDb = () => {
  const rows = new Map<string, unknown>();
  return {
    rows,
    query: async (sql: string, params?: unknown[]) => {
      if (sql.startsWith('SELECT key, value')) return [...rows].map(([key, value]) => ({ key, value }));
      if (sql.startsWith('INSERT INTO site_settings')) rows.set(params![0] as string, JSON.parse(params![1] as string));
      return [];
    },
  };
};
const actor = { id: 'u1' } as never;
const audit = { record: () => undefined } as never;

describe('contact page settings', () => {
  it('validates contact fields and rejects store-detail fields', () => {
    const ok = plainToInstance(ContactSettingsDto, { supportEmail: 'a@b.co', showMap: true, social: { linkedin: 'https://linkedin.com/x' } });
    expect(validateSync(ok, { whitelist: true, forbidNonWhitelisted: true })).toHaveLength(0);
    const bad = plainToInstance(ContactSettingsDto, { supportEmail: 'nope', social: { x: 'http://x.com' } });
    expect(validateSync(bad).map((e) => e.property).sort()).toEqual(['social', 'supportEmail']);
    const extra = plainToInstance(ContactSettingsDto, { marketplaceName: 'Hack' });
    expect(validateSync(extra, { whitelist: true, forbidNonWhitelisted: true })).not.toHaveLength(0);
  });

  it('saves any social network, in order', async () => {
    const db = fakeDb();
    const site = new SiteService(db as never, audit);
    const links = [
      { label: 'Snapchat', url: 'https://snapchat.com/add/shop', icon: 'snapchat' },
      { label: 'Our blog', url: 'https://blog.shop.in', iconUrl: 'https://cdn.shop.in/banners/blog.png' },
    ];
    const dto = plainToInstance(ContactSettingsDto, { socialLinks: links });
    expect(validateSync(dto, { whitelist: true, forbidNonWhitelisted: true })).toHaveLength(0);
    const bad = plainToInstance(ContactSettingsDto, { socialLinks: [{ label: '', url: 'http://x' }] });
    expect(validateSync(bad)).not.toHaveLength(0);
    const badLogo = plainToInstance(ContactSettingsDto, { socialLinks: [{ label: 'A', url: 'https://a.in', iconUrl: 'javascript:alert(1)' }] });
    expect(validateSync(badLogo)).not.toHaveLength(0);
    const badIcon = plainToInstance(ContactSettingsDto, { socialLinks: [{ label: 'A', url: 'https://a.in', icon: '<svg>' }] });
    expect(validateSync(badIcon)).not.toHaveLength(0);
    db.rows.set('general', { marketplaceName: 'S', social: { facebook: 'https://facebook.com/s' } });
    expect((await site.saveContact({ socialLinks: links } as never, actor)).socialLinks).toEqual(links);
    expect((await site.publicSite()).general.socialLinks).toEqual(links); // facebook was removed and stays removed
    expect((await site.saveContact({ socialLinks: [] } as never, actor)).socialLinks).toEqual([]);
  });

  it('keeps contact and store details independent', async () => {
    const db = fakeDb();
    const site = new SiteService(db as never, audit);
    await site.saveGeneral({ marketplaceName: 'Shop', tagline: 'T' } as never, actor);
    await site.saveContact({ supportEmail: 'help@shop.in', supportHours: '9-5', social: { instagram: 'https://instagram.com/s' } } as never, actor);
    // A store-details save that tries to change contact fields leaves them alone.
    await site.saveGeneral({ marketplaceName: 'Shop 2', supportEmail: 'evil@x.com', social: {} } as never, actor);
    expect(db.rows.get('general')).toMatchObject({ marketplaceName: 'Shop 2', supportEmail: 'help@shop.in', supportHours: '9-5' });
    // Old fixed links are served as the new list.
    expect((await site.contact()).socialLinks).toEqual([{ label: 'Instagram', url: 'https://instagram.com/s', icon: 'instagram' }]);
    // A contact save clears fields left out, and keeps store details.
    expect(await site.saveContact({ supportPhone: '+91 1234567' } as never, actor)).toEqual({ supportPhone: '+91 1234567', social: {}, socialLinks: [] });
    expect(db.rows.get('general')).toEqual({ marketplaceName: 'Shop 2', supportPhone: '+91 1234567' });
    // The storefront's public endpoint serves the new details.
    expect((await site.publicSite()).general).toEqual({ marketplaceName: 'Shop 2', supportPhone: '+91 1234567', social: {}, socialLinks: [] });
  });
});

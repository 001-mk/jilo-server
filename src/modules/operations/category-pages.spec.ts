import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { CollectionsSettingsDto, LAYOUT_DEFAULTS } from './site-layout.js';

describe('category page settings', () => {
  const errors = (categoryPages?: unknown[]) => validateSync(plainToInstance(CollectionsSettingsDto, {
    ...LAYOUT_DEFAULTS.collections, categoryPages,
  }), { whitelist: true, forbidNonWhitelisted: true });
  const page = { key: 'department:painting', theme: 'forest' };

  it('supports existing settings, the directory, departments and catalog IDs', () => {
    expect(errors()).toEqual([]);
    expect(errors([page, { ...page, key: 'directory' }, { ...page, key: 'fed9fc66-426a-485c-8d12-9de22ec01cfc' }])).toEqual([]);
  });

  it('rejects duplicate pages, unsupported colors and unsafe image URLs', () => {
    expect(errors([page, page])).toHaveLength(1);
    expect(errors([{ ...page, theme: 'invalid' }])).toHaveLength(1);
    expect(errors([{ ...page, imageUrl: 'http://example.org/file.png' }])).toHaveLength(1);
  });
});

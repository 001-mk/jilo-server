import { toPrefixTsQuery } from './products.service.js';

describe('toPrefixTsQuery', () => {
  it('turns words into an AND of prefix terms', () => {
    expect(toPrefixTsQuery('Mango Pick')).toBe('mango:* & pick:*');
  });

  it('strips tsquery operators and punctuation so input cannot break the query', () => {
    expect(toPrefixTsQuery("mango' | !(pickle) & <-> :*")).toBe('mango:* & pickle:*');
  });

  it('keeps non-Latin letters and digits', () => {
    expect(toPrefixTsQuery('आम 500g')).toBe('आम:* & 500g:*');
  });

  it('returns null when nothing searchable is left', () => {
    expect(toPrefixTsQuery('!!! ---')).toBeNull();
  });

  it('caps the number of terms', () => {
    expect(toPrefixTsQuery('a b c d e f g h i j')?.split(' & ')).toHaveLength(8);
  });
});

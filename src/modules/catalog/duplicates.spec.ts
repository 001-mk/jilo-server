import { describe, expect, it } from 'vitest';
import { sizesConflict, titleSimilarity, titleTokens } from './duplicates.js';

describe('duplicate title matching', () => {
  it('ignores case, punctuation, accents and filler words', () => {
    expect(titleSimilarity('Amul Butter - 500 g (Pack)', 'amul butter 500g')).toBe(1);
    expect(titleSimilarity('Café Coffee Powder', 'cafe coffee powder')).toBe(1);
  });

  it('keeps sizes attached so different sizes are different products', () => {
    expect(titleTokens('Shampoo 340 ml').has('340ml')).toBe(true);
    expect(sizesConflict('Shampoo 340 ml', 'Shampoo 650ml')).toBe(true);
    expect(sizesConflict('Shampoo 340 ml', 'Shampoo 340ml bottle')).toBe(false);
    expect(sizesConflict('Shampoo', 'Shampoo 650ml')).toBe(false);
  });

  it('scores near-identical titles high and unrelated ones low', () => {
    expect(titleSimilarity('Redmi Note 14 Pro 5G 8GB 256GB Black', 'Redmi Note 14 Pro 5G Black 8GB 256GB')).toBe(1);
    expect(titleSimilarity('Cotton Kurta for Men Blue', 'Steel Water Bottle 1L')).toBe(0);
    expect(titleSimilarity('', 'anything')).toBe(0);
  });
});

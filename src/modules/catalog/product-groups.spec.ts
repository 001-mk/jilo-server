import { describe, expect, it } from 'vitest';
import { rankOffers, type SellerOffer } from './product-groups.js';

const offer = (o: Partial<SellerOffer> & { storeName: string }): SellerOffer => ({
  productId: o.storeName,
  slug: o.storeName,
  vendorId: o.storeName,
  storeSlug: o.storeName,
  price: 1000,
  compareAtPrice: null,
  inStock: true,
  sellerRating: 4,
  sellerReviews: 50,
  verified: true,
  localDelivery: false,
  onHoliday: false,
  ...o,
});

describe('rankOffers', () => {
  it('puts the cheapest buyable offer first and marks the best price', () => {
    const r = rankOffers([offer({ storeName: 'A', price: 1200 }), offer({ storeName: 'B', price: 999 }), offer({ storeName: 'C', price: 1100 })]);
    expect(r.map((o) => o.storeName)).toEqual(['B', 'C', 'A']);
    expect(r.map((o) => o.bestPrice)).toEqual([true, false, false]);
    expect(r.map((o) => o.rank)).toEqual([1, 2, 3]);
  });

  it('never ranks an out-of-stock or on-holiday seller above one you can buy from', () => {
    const r = rankOffers([offer({ storeName: 'Cheap but empty', price: 500, inStock: false }), offer({ storeName: 'Away', price: 600, onHoliday: true }), offer({ storeName: 'Open', price: 900 })]);
    expect(r[0]!.storeName).toBe('Open');
    expect(r[0]!.bestPrice).toBe(true);
    expect(r.find((o) => o.storeName === 'Cheap but empty')!.bestPrice).toBe(false);
  });

  it('breaks price ties by rating, treating a handful of reviews as neutral', () => {
    const r = rankOffers([
      offer({ storeName: 'New 5-star', sellerRating: 5, sellerReviews: 1 }),
      offer({ storeName: 'Established', sellerRating: 4.4, sellerReviews: 300 }),
    ]);
    expect(r[0]!.storeName).toBe('Established');
    expect(r.every((o) => o.bestPrice)).toBe(true); // same price: both are the best price
  });

  it('handles a group with no buyable offer', () => {
    const r = rankOffers([offer({ storeName: 'X', inStock: false })]);
    expect(r[0]!.bestPrice).toBe(false);
  });
});

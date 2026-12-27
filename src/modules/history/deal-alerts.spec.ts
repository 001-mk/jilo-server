import type { DataSource } from 'typeorm';
import type { AuthUser } from '../../common/types.js';
import type { MailService } from '../mail/mail.service.js';
import { DealAlerts, describeDeal, type ViewedDeal } from './deal-alerts.js';

const offer: ViewedDeal = {
  userId: 'user',
  email: 'test@example.com',
  token: 'token',
  offer: 'item/test/13000',
  name: 'Chair',
  slug: 'wood chair',
  store: 'Local',
  code: null,
  minimum: null,
  price: '13000',
  discounted: true,
};

function worker() {
  const query = vi.fn();
  const mail = { enabled: true, sendDeal: vi.fn(), appUrl: () => 'https://example.com' };
  const service = new DealAlerts({ query } as unknown as DataSource, mail as unknown as MailService);
  return { query, mail, service };
}

it('uses minor units and includes coupon conditions without promising an item discount', () => {
  expect(describeDeal(offer)).toContain('₹130.00');
  expect(describeDeal({ ...offer, code: 'SAVE', minimum: '20000' })).toContain(
    'SAVE at Local on eligible orders of ₹200.00',
  );
});

it('does not claim an offer if delivery is disabled or send after consent is revoked', async () => {
  const { query, mail, service } = worker();
  mail.enabled = false;
  await service.notify();
  expect(query).not.toHaveBeenCalled();
  mail.enabled = true;
  query.mockResolvedValueOnce([offer]).mockResolvedValueOnce([]);
  await service.notify();
  expect(mail.sendDeal).not.toHaveBeenCalled();
});

it('rejects an unverified subscription and accepts account opt-out', async () => {
  const { query, service } = worker();
  query.mockResolvedValue([]);
  const user = { id: 'test' } as AuthUser;
  await expect(service.setPreference(user, true)).rejects.toThrow('Verify');
  await expect(service.setPreference(user, false)).resolves.toEqual({ enabled: false });
});

it('links the item, supplies an unsubscribe token and releases failed sends', async () => {
  const { query, mail, service } = worker();
  query.mockResolvedValueOnce([offer]).mockResolvedValueOnce([{}]);
  mail.sendDeal.mockRejectedValueOnce(new Error('unavailable'));
  await service.notify();
  expect(mail.sendDeal).toHaveBeenCalledWith(
    offer.email,
    expect.objectContaining({
      actionUrl: 'https://example.com/products/wood%20chair',
      unsubscribeUrl: 'https://example.com/newsletter/unsubscribe/?token=token',
    }),
    'viewed/user/item/test/13000',
  );
  expect(query).toHaveBeenLastCalledWith(expect.stringContaining('DELETE FROM viewed_deal_receipts'), [
    'user',
    offer.offer,
  ]);
});

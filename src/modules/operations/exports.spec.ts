import type { Response } from 'express';
import { expect, it, vi } from 'vitest';
import { ExportsService } from './exports.js';

it('exports encoded unsubscribe links only for valid text tokens and omits the internal column', async () => {
  const query = vi.fn().mockResolvedValue([
    { Email: 'active@example.com', __token: 'a+b&c' },
    { Email: 'inactive@example.com', __token: null },
    { Email: 'invalid@example.com', __token: {} },
  ]);
  const service = new ExportsService(
    { query } as never,
    { record: vi.fn() } as never,
    { get: () => 'https://example.com' } as never,
  );
  const send = vi.fn();
  await service.send('newsletter', {}, null, 'actor', { set: vi.fn(), send } as unknown as Response);
  expect(send).toHaveBeenCalledWith(
    '\uFEFFEmail,Unsubscribe link\r\n' +
      'active@example.com,https://example.com/newsletter/unsubscribe/?token=a%2Bb%26c\r\n' +
      'inactive@example.com,\r\ninvalid@example.com,\r\n',
  );
});

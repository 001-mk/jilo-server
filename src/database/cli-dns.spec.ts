import { lookup } from 'node:dns/promises';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cliDns } from './cli-dns.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

const options = {
  type: 'postgres' as const,
  url: 'postgresql://user:password@test.neon.tech/store?sslmode=verify-full&channel_binding=require',
};
const request = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset());
  vi.mocked(lookup)
    .mockReset()
    .mockRejectedValue(Object.assign(new Error('unresolved'), { code: 'ENOTFOUND' }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it('uses system DNS first and leaves other providers and disabled configurations alone', async () => {
  const local = { ...options, url: 'postgresql://localhost/store' };
  expect(await cliDns(options, false)).toBe(options);
  expect(await cliDns(local, true)).toBe(local);
  expect(lookup).not.toHaveBeenCalled();
  vi.mocked(lookup).mockResolvedValueOnce({ address: '192.0.2.1', family: 4 });
  expect(await cliDns(options, true)).toBe(options);
  expect(request).not.toHaveBeenCalled();
});

it('sends only the public host to DNS and preserves the original TLS identity', async () => {
  request.mockResolvedValueOnce(Response.json({ Answer: [{ type: 1, data: '192.0.2.1' }] }));
  expect(await cliDns(options, true)).toMatchObject({
    url: 'postgresql://user:password@192.0.2.1/store?channel_binding=require',
    ssl: { servername: 'test.neon.tech', rejectUnauthorized: true },
  });
  expect(request).toHaveBeenCalledWith('https://dns.google/resolve?type=A&name=test.neon.tech', expect.any(Object));
});

it('rejects ambiguous TLS options and empty DNS answers', async () => {
  await expect(cliDns({ ...options, url: options.url + '&ssl=false' }, true)).rejects.toThrow('verify-full');
  request.mockResolvedValueOnce(Response.json({ Answer: [] }));
  await expect(cliDns(options, true)).rejects.toThrow('No IPv4');
});

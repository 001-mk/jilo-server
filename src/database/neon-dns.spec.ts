import { lookup } from 'node:dns/promises';
import { Socket, type TcpSocketConnectOpts } from 'node:net';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { neonDnsOptions } from './neon-dns.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));

const url = new URL('postgresql://user:password@test.neon.tech/store?sslmode=verify-full&channel_binding=require');
const request = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', request.mockReset());
  vi.mocked(lookup)
    .mockReset()
    .mockRejectedValue(Object.assign(new Error('unresolved'), { code: 'ENOTFOUND' }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Capture the lookup supplied to Node without making a TCP connection.
function resolveConnection() {
  const socket = new Socket();
  const connect = vi.spyOn(Socket.prototype, 'connect').mockReturnValue(socket);
  const stream = neonDnsOptions(url, true).stream!();
  stream.connect(5432, url.hostname);
  const [options] = connect.mock.calls[0] as unknown as [TcpSocketConnectOpts];
  connect.mockRestore();
  expect(options.host).toBe(url.hostname);
  return new Promise((resolve, reject) => {
    options.lookup!(url.hostname, {}, (error, address) => (error ? reject(error) : resolve(address)));
  });
}

it('does not change other providers or disabled connections', () => {
  expect(neonDnsOptions(url, false)).toEqual({});
  expect(neonDnsOptions(new URL('postgresql://localhost/store'), true)).toEqual({});
  expect(neonDnsOptions(new URL('postgresql://test.neon.tech.example/store'), true)).toEqual({});
});

it('prefers system DNS and never sends credentials to the fallback', async () => {
  vi.mocked(lookup).mockResolvedValueOnce({ address: '192.0.2.1', family: 4 });
  await expect(resolveConnection()).resolves.toBe('192.0.2.1');
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(Response.json({ Answer: [{ type: 1, data: '192.0.2.2' }] }));
  await expect(resolveConnection()).resolves.toBe('192.0.2.2');
  expect(request).toHaveBeenCalledWith('https://dns.google/resolve?type=A&name=test.neon.tech', expect.any(Object));
  expect(lookup).toHaveBeenCalledTimes(2);
});

it('rejects ambiguous TLS options and empty DNS answers', async () => {
  for (const suffix of ['&ssl=false', '&sslmode=disable']) {
    expect(() => neonDnsOptions(new URL(url.href + suffix), true)).toThrow('verify-full');
  }
  request.mockResolvedValueOnce(Response.json({ Answer: [] }));
  await expect(resolveConnection()).rejects.toMatchObject({ code: 'ENOTFOUND' });
});

it('does not use public DNS for unrelated system errors', async () => {
  vi.mocked(lookup).mockRejectedValueOnce(Object.assign(new Error('local failure'), { code: 'EMFILE' }));
  await expect(resolveConnection()).rejects.toMatchObject({ cause: { code: 'EMFILE' } });
  expect(request).not.toHaveBeenCalled();
});

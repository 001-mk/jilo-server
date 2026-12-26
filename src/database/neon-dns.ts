import { lookup } from 'node:dns/promises';
import { isIPv4, Socket, type LookupFunction } from 'node:net';

async function resolveNeon(host: string) {
  try {
    return await lookup(host);
  } catch (error) {
    if (!['ENOTFOUND', 'EAI_AGAIN', 'EREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }

  const response = await fetch('https://dns.google/resolve?type=A&name=' + encodeURIComponent(host), {
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Public DNS lookup failed for the Neon endpoint.');
  const answer = (await response.json()) as { Answer?: { type: number; data: string }[] };
  const address = answer.Answer?.find((item) => item.type === 1 && isIPv4(item.data))?.data;
  if (!address) throw new Error('No IPv4 address found for the Neon endpoint.');
  return { address, family: 4 };
}

/** Attach a resolver only to pg sockets. Keep the original hostname for SNI and certificate verification. */
export function neonDnsOptions(url: URL, enabled: boolean) {
  if (!enabled || !url.hostname.endsWith('.neon.tech')) return {};
  if (
    url.searchParams.getAll('sslmode').length !== 1 ||
    url.searchParams.get('sslmode') !== 'verify-full' ||
    [...url.searchParams.keys()].some((key) => !['sslmode', 'channel_binding'].includes(key))
  ) {
    throw new Error('Neon DNS fallback requires sslmode=verify-full and supports only channel_binding alongside it.');
  }

  const resolve: LookupFunction = (host, _options, callback) => {
    if (host !== url.hostname) return callback(new Error('Unexpected database hostname'), '');
    void resolveNeon(host).then(
      ({ address, family }) => callback(null, address, family),
      (error: Error) =>
        callback(Object.assign(new Error('Neon DNS lookup failed', { cause: error }), { code: 'ENOTFOUND' }), ''),
    );
  };

  return {
    stream() {
      const socket = new Socket();
      const connect = socket.connect.bind(socket);
      // pg calls stream.connect(port, host). Node accepts a custom lookup in its options overload.
      return Object.assign(socket, {
        connect(port: number, host: string) {
          return connect({ port, host, lookup: resolve, autoSelectFamily: false });
        },
      });
    },
  };
}

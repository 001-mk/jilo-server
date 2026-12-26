import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import type { DataSourceOptions } from 'typeorm';

/** Local CLI only. Resolve public Neon endpoints without persisting addresses or changing system DNS. */
export async function cliDns(options: DataSourceOptions, enabled: boolean): Promise<DataSourceOptions> {
  if (!enabled || options.type !== 'postgres' || !options.url) return options;
  const url = new URL(options.url);
  const host = url.hostname;
  if (!host.endsWith('.neon.tech')) return options;

  try {
    await lookup(host);
    return options;
  } catch (error) {
    if (!['ENOTFOUND', 'EAI_AGAIN', 'EREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  }

  // URL SSL parameters override pg's explicit servername. Only handle the verified Neon URL form.
  if (
    url.searchParams.get('sslmode') !== 'verify-full' ||
    [...url.searchParams.keys()].some((key) => !['sslmode', 'channel_binding'].includes(key))
  ) {
    throw new Error(
      'Neon CLI DNS fallback requires sslmode=verify-full and supports only channel_binding alongside it.',
    );
  }
  const response = await fetch('https://dns.google/resolve?type=A&name=' + encodeURIComponent(host), {
    signal: AbortSignal.timeout(8000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error('Public DNS lookup failed for the Neon endpoint.');
  const answer = (await response.json()) as { Answer?: { type: number; data: string }[] };
  const address = answer.Answer?.find((item) => item.type === 1 && isIPv4(item.data))?.data;
  if (!address) throw new Error('No IPv4 address found for the Neon endpoint.');

  url.hostname = address;
  const ssl = { servername: host, rejectUnauthorized: true } satisfies ConnectionOptions;
  url.searchParams.delete('sslmode');
  return {
    ...options,
    url: url.href,
    ssl,
  };
}

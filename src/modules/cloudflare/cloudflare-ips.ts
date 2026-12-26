import proxyAddr from 'proxy-addr';

/**
 * Cloudflare edge ranges, from https://www.cloudflare.com/ips/ .
 * They change rarely; review this list when Cloudflare announces new ranges.
 */
export const CLOUDFLARE_IP_RANGES = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

/**
 * Express `trust proxy` value: only Cloudflare (and a local reverse proxy) may set
 * X-Forwarded-For, so req.ip is the real visitor IP and cannot be spoofed by clients
 * that reach the origin directly.
 */
export const TRUSTED_PROXIES = ['loopback', 'uniquelocal', ...CLOUDFLARE_IP_RANGES];

const isCloudflare = proxyAddr.compile(CLOUDFLARE_IP_RANGES);
const isLocal = proxyAddr.compile(['loopback', 'uniquelocal']);

export function isCloudflareOrLocal(address: string | undefined): boolean {
  if (!address) return false;
  return isCloudflare(address, 0) || isLocal(address, 0);
}

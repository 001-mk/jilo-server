import { createHmac } from 'node:crypto';
import { safeEqual } from '../../common/utils/crypto.util.js';

/** Webhooks older or newer than this are rejected (replay protection). */
const TOLERANCE_SECONDS = 5 * 60;

/**
 * Verifies a Svix-signed webhook (the scheme Resend uses).
 * signature = base64(HMAC-SHA256(base64decode(secret without "whsec_"), `${id}.${timestamp}.${rawBody}`)),
 * sent as one or more space-separated "v1,<signature>" entries in the svix-signature header.
 */
export function verifySvixSignature(
  secret: string,
  headers: { id?: string; timestamp?: string; signature?: string },
  rawBody: Buffer | string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  const { id, timestamp, signature } = headers;
  if (!secret || !id || !timestamp || !signature) return false;

  const ts = Number(timestamp);
  if (!Number.isInteger(ts) || Math.abs(nowSeconds - ts) > TOLERANCE_SECONDS) return false;

  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const expected = createHmac('sha256', key)
    .update(`${id}.${timestamp}.`)
    .update(typeof rawBody === 'string' ? Buffer.from(rawBody) : rawBody)
    .digest('base64');

  return signature
    .split(' ')
    .map((part) => part.split(','))
    .some(([version, sig]) => version === 'v1' && typeof sig === 'string' && safeEqual(sig, expected));
}

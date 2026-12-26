import { createHmac } from 'node:crypto';
import { verifySvixSignature } from './svix.js';

const secretBytes = Buffer.from('super-secret-webhook-key-123456');
const secret = `whsec_${secretBytes.toString('base64')}`;
const body = JSON.stringify({ type: 'email.bounced', data: { to: ['a@example.com'] } });
const now = 1_800_000_000;

const sign = (id: string, ts: number, payload: string) =>
  createHmac('sha256', secretBytes).update(`${id}.${ts}.${payload}`).digest('base64');

describe('verifySvixSignature', () => {
  it('accepts a valid signature', () => {
    const signature = `v1,${sign('msg_1', now, body)}`;
    expect(verifySvixSignature(secret, { id: 'msg_1', timestamp: String(now), signature }, body, now)).toBe(true);
  });

  it('accepts when one of several signatures matches (secret rotation)', () => {
    const signature = `v1,AAAA v1,${sign('msg_1', now, body)}`;
    expect(verifySvixSignature(secret, { id: 'msg_1', timestamp: String(now), signature }, body, now)).toBe(true);
  });

  it('rejects a tampered body', () => {
    const signature = `v1,${sign('msg_1', now, body)}`;
    expect(verifySvixSignature(secret, { id: 'msg_1', timestamp: String(now), signature }, body + ' ', now)).toBe(
      false,
    );
  });

  it('rejects a replay outside the 5-minute window', () => {
    const old = now - 600;
    const signature = `v1,${sign('msg_1', old, body)}`;
    expect(verifySvixSignature(secret, { id: 'msg_1', timestamp: String(old), signature }, body, now)).toBe(false);
  });

  it('rejects missing headers or wrong secret', () => {
    const signature = `v1,${sign('msg_1', now, body)}`;
    expect(verifySvixSignature(secret, { id: 'msg_1', timestamp: String(now) }, body, now)).toBe(false);
    expect(verifySvixSignature('whsec_d3Jvbmc=', { id: 'msg_1', timestamp: String(now), signature }, body, now)).toBe(
      false,
    );
  });
});

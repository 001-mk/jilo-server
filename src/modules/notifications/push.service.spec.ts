import { describe, expect, it } from 'vitest';
import { isPushEndpoint, pushPayload } from './push.service.js';

describe('isPushEndpoint', () => {
  it("accepts the browsers' own push services", () => {
    for (const u of [
      'https://fcm.googleapis.com/fcm/send/abc:def',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
      'https://web.push.apple.com/QOx1',
      'https://wns2-par02p.notify.windows.com/w/?token=x',
    ])
      expect(isPushEndpoint(u)).toBe(true);
  });

  it('refuses anything else, so the server never calls arbitrary or internal URLs', () => {
    for (const u of [
      'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com:8443/x',
      'https://evil.example/fcm.googleapis.com',
      'https://fcm.googleapis.com.evil.example/x',
      'https://169.254.169.254/latest/meta-data',
      'https://localhost/x',
      'not a url',
    ])
      expect(isPushEndpoint(u)).toBe(false);
  });
});

describe('pushPayload', () => {
  it('keeps links on our own site and trims long text', () => {
    const p = JSON.parse(pushPayload({ type: 'order.new', title: 'x'.repeat(300), body: 'y'.repeat(500), link: '/orders?id=1' }));
    expect(p).toMatchObject({ link: '/orders?id=1', tag: 'order.new' });
    expect(p.title).toHaveLength(120);
    expect(p.body).toHaveLength(240);
    for (const link of ['https://evil.example', '//evil.example', 'javascript:alert(1)', null])
      expect(JSON.parse(pushPayload({ type: 't', title: 't', link })).link).toBe('/');
  });
});

describe('web-push v4 with our call shape (no network)', () => {
  it('encrypts the payload and signs a VAPID header for a real browser key pair', async () => {
    const { createECDH, randomBytes } = await import('node:crypto');
    const { generateVAPIDKeys, generateRequestDetails } = await import('web-push');
    const vapid = generateVAPIDKeys();
    const browser = createECDH('prime256v1');
    browser.generateKeys();
    const sub = {
      endpoint: 'https://fcm.googleapis.com/fcm/send/test-token',
      keys: { p256dh: browser.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
    };
    const req = generateRequestDetails(sub, pushPayload({ type: 'order.new', title: 'New order', link: '/orders' }), {
      vapidDetails: { subject: 'mailto:test@example.com', publicKey: vapid.publicKey, privateKey: vapid.privateKey },
      TTL: 60,
    }) as { method: string; endpoint: string; headers: Record<string, string>; body: Buffer };
    expect(req.method).toBe('POST');
    expect(req.endpoint).toBe(sub.endpoint);
    expect(req.headers['Content-Encoding']).toBe('aes128gcm');
    expect(req.headers.Authorization).toMatch(/^vapid t=.+, k=/);
    expect(Buffer.isBuffer(req.body) && req.body.length).toBeGreaterThan(50);
    expect(req.body.includes(Buffer.from('New order'))).toBe(false); // encrypted, not plain text
  });
});

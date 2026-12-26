import { describe, expect, it } from 'vitest';
import { signAdToken, verifyAdToken } from './sponsored.js';

const KEY = 'k'.repeat(64);
const CAMPAIGN = '11111111-1111-4111-8111-111111111111';

describe('ad click tokens', () => {
  it('round-trips the campaign and the bid it was served at', () => {
    const t = signAdToken(KEY, CAMPAIGN, 500, 1_000);
    expect(verifyAdToken(KEY, t, 1_000)).toEqual({ campaignId: CAMPAIGN, bid: 500 });
  });

  it('expires after 30 minutes', () => {
    const t = signAdToken(KEY, CAMPAIGN, 500, 0);
    expect(verifyAdToken(KEY, t, 29 * 60_000)).not.toBeNull();
    expect(verifyAdToken(KEY, t, 31 * 60_000)).toBeNull();
  });

  it('rejects another key, a tampered body or signature, and junk', () => {
    const t = signAdToken(KEY, CAMPAIGN, 500, 0);
    expect(verifyAdToken('x'.repeat(64), t, 0)).toBeNull();
    const [body, sig] = t.split('.');
    const raised = Buffer.from(JSON.stringify({ c: CAMPAIGN, b: 50_000, e: 9e15 })).toString('base64url');
    expect(verifyAdToken(KEY, `${raised}.${sig}`, 0)).toBeNull();
    expect(verifyAdToken(KEY, `${body}.${sig!.slice(0, -2)}AA`, 0)).toBeNull();
    for (const junk of ['', '.', 'abc', `${body}.`, 'a.b.c', 'x'.repeat(500)]) expect(verifyAdToken(KEY, junk, 0)).toBeNull();
  });
});

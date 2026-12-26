import { base32Decode, base32Encode, generateRecoveryCodes, generateTotpSecret, totpAt, verifyTotp } from './totp.js';

// RFC 6238 Appendix B test vectors use the ASCII secret "12345678901234567890" with 8 digits.
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890'));

describe('TOTP (RFC 6238)', () => {
  it.each([
    [59, '94287082'],
    [1111111109, '07081804'],
    [1111111111, '14050471'],
    [1234567890, '89005924'],
    [2000000000, '69279037'],
  ])('matches the RFC test vector at T=%i', (seconds, expected) => {
    expect(totpAt(RFC_SECRET, Math.floor(seconds / 30), 8)).toBe(expected);
  });

  it('round-trips base32', () => {
    const buf = Buffer.from('hello world, 2fa!');
    expect(base32Decode(base32Encode(buf))).toEqual(buf);
  });

  it('accepts the current code and the adjacent window, rejects others', () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const counter = Math.floor(now / 30_000);
    expect(verifyTotp(secret, totpAt(secret, counter), null, now)).toBe(counter);
    expect(verifyTotp(secret, totpAt(secret, counter - 1), null, now)).toBe(counter - 1);
    expect(verifyTotp(secret, totpAt(secret, counter - 3), null, now)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', null, now)).toBeNull();
  });

  it('rejects a replayed code', () => {
    const secret = generateTotpSecret();
    const now = 1_800_000_000_000;
    const counter = Math.floor(now / 30_000);
    const code = totpAt(secret, counter);
    expect(verifyTotp(secret, code, counter, now)).toBeNull();
  });

  it('creates unique recovery codes in XXXX-XXXX format', () => {
    const codes = generateRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    codes.forEach((c) => expect(c).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/));
  });
});

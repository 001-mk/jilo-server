import { describe, expect, it } from 'vitest';
import { MessagingService } from './messaging.module.js';

describe('MessagingService.normalize', () => {
  it('turns Indian mobile numbers into E.164', () => {
    expect(MessagingService.normalize('98765 43210')).toBe('+919876543210');
    expect(MessagingService.normalize('09876543210')).toBe('+919876543210');
    expect(MessagingService.normalize('919876543210')).toBe('+919876543210');
    expect(MessagingService.normalize('+44 7700 900123')).toBe('+447700900123');
  });
  it('rejects landlines and junk', () => {
    expect(MessagingService.normalize('12345')).toBeNull();
    expect(MessagingService.normalize('0442345678')).toBeNull();
    expect(MessagingService.normalize(null)).toBeNull();
  });
});

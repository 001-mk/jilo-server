import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';

interface SiteVerifyResponse {
  success: boolean;
  'error-codes'?: string[];
}

/** Cloudflare Turnstile (privacy-friendly CAPTCHA) server-side verification. */
@Injectable()
export class TurnstileService {
  private readonly logger = new Logger(TurnstileService.name);
  private readonly secret: string;

  constructor(config: ConfigService<AppConfig, true>) {
    this.secret = config.get('cloudflare', { infer: true }).turnstileSecret;
    if (!this.secret) {
      const level = config.get('isProduction', { infer: true }) ? 'warn' : 'log';
      this.logger[level]('TURNSTILE_SECRET_KEY not set: bot protection on auth/contact forms is disabled');
    }
  }

  get enabled(): boolean {
    return Boolean(this.secret);
  }

  async verify(token: string | undefined, remoteIp: string | undefined): Promise<boolean> {
    if (!this.enabled) return true;
    if (!token || token.length > 2048) return false;

    try {
      const body = new URLSearchParams({ secret: this.secret, response: token });
      if (remoteIp) body.set('remoteip', remoteIp);
      const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        body,
        signal: AbortSignal.timeout(5000),
      });
      const data = (await res.json()) as SiteVerifyResponse;
      if (!data.success) this.logger.debug(`Turnstile rejected: ${data['error-codes']?.join(',')}`);
      return data.success === true;
    } catch (err) {
      // Fail closed: if Cloudflare cannot be reached the protected form is refused.
      this.logger.error(`Turnstile verification failed: ${(err as Error).message}`);
      return false;
    }
  }
}

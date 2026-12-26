import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Response } from 'express';
import type { AppConfig } from '../../config/configuration.js';

/**
 * Auth lives only in httpOnly cookies, never in JS-readable storage.
 * With COOKIE_SECURE=true the `__Host-` prefix makes the browser refuse the cookie
 * unless it is Secure, host-only and Path=/, which blocks subdomain cookie injection.
 */
@Injectable()
export class CookieService {
  readonly accessCookie: string;
  readonly refreshCookie: string;
  readonly csrfCookie: string;
  private readonly base: CookieOptions;
  private readonly refreshPath: string;

  constructor(config: ConfigService<AppConfig, true>) {
    const cookie = config.get('cookie', { infer: true });
    const apiPrefix = config.get('apiPrefix', { infer: true });
    const hostPrefix = cookie.secure ? (cookie.domain ? '__Secure-' : '__Host-') : '';
    const securePrefix = cookie.secure ? '__Secure-' : '';

    this.accessCookie = `${hostPrefix}mogo_at`;
    this.refreshCookie = `${securePrefix}mogo_rt`;
    this.csrfCookie = `${hostPrefix}mogo_csrf`;
    this.refreshPath = `/${apiPrefix.replace(/^\/+|\/+$/g, '')}/auth`;
    this.base = {
      httpOnly: true,
      secure: cookie.secure,
      sameSite: cookie.sameSite,
      domain: cookie.domain,
    };
  }

  setSessionCookies(
    res: Response,
    tokens: { accessToken: string; accessTtlSeconds: number; refreshToken: string; refreshExpiresAt: Date },
  ): void {
    res.cookie(this.accessCookie, tokens.accessToken, {
      ...this.base,
      path: '/',
      maxAge: tokens.accessTtlSeconds * 1000,
    });
    // Refresh token is only ever sent to /auth/* so ordinary API calls never carry it.
    res.cookie(this.refreshCookie, tokens.refreshToken, {
      ...this.base,
      path: this.refreshPath,
      expires: tokens.refreshExpiresAt,
    });
  }

  clearSessionCookies(res: Response): void {
    res.clearCookie(this.accessCookie, { ...this.base, path: '/' });
    res.clearCookie(this.refreshCookie, { ...this.base, path: this.refreshPath });
  }

  setCsrfCookie(res: Response, value: string): void {
    res.cookie(this.csrfCookie, value, { ...this.base, path: '/' });
  }
}

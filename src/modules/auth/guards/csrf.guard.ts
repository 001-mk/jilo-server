import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import type { AppConfig } from '../../../config/configuration.js';
import { SKIP_CSRF_KEY } from '../../../common/decorators.js';
import { hmacSha256Hex, safeEqual } from '../../../common/utils/crypto.util.js';
import { CookieService } from '../cookie.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
export const CSRF_HEADER = 'x-csrf-token';

/**
 * Signed double-submit CSRF protection for cookie-authenticated requests.
 * GET /auth/csrf sets a random httpOnly cookie and returns HMAC(secret, cookie);
 * every state-changing request must echo that HMAC in the X-CSRF-Token header.
 * A cross-site page can neither read the token nor send a custom header
 * (CORS preflight fails), and the Origin header is checked as a second layer.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  private readonly secret: string;
  private readonly allowedOrigins: Set<string>;

  constructor(
    private readonly reflector: Reflector,
    private readonly cookies: CookieService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.secret = config.get('auth', { infer: true }).csrfSecret;
    this.allowedOrigins = new Set(config.get('corsOrigins', { infer: true }));
  }

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(req.method)) return true;

    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_CSRF_KEY, [context.getHandler(), context.getClass()]);
    if (skip) return true;

    const origin = req.get('origin');
    if (origin && !this.allowedOrigins.has(origin)) {
      throw new ForbiddenException('Origin not allowed');
    }

    const cookieValue: unknown = req.cookies?.[this.cookies.csrfCookie];
    const header = req.get(CSRF_HEADER);
    if (typeof cookieValue !== 'string' || !cookieValue || !header) {
      throw new ForbiddenException('Missing CSRF token');
    }
    if (!safeEqual(this.sign(cookieValue), header)) {
      throw new ForbiddenException('Invalid CSRF token');
    }
    return true;
  }

  sign(cookieValue: string): string {
    return hmacSha256Hex(this.secret, cookieValue);
  }
}

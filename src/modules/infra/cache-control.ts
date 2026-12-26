import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import type { Observable } from 'rxjs';

const CACHE_CONTROL_KEY = 'cacheControl';

/**
 * Lets Cloudflare cache a public, non-personalised GET at the edge.
 * `maxAge` is for browsers, `sMaxAge` for Cloudflare; stale content is served while revalidating.
 * Only use on responses that are identical for every visitor.
 */
export const EdgeCache = (maxAge: number, sMaxAge = maxAge * 5) =>
  SetMetadata(
    CACHE_CONTROL_KEY,
    `public, max-age=${maxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=${sMaxAge * 2}`,
  );

/** Everything not marked @EdgeCache is private and never stored by browsers or CDNs. */
@Injectable()
export class CacheControlInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() === 'http') {
      const value = this.reflector.get<string | undefined>(CACHE_CONTROL_KEY, context.getHandler());
      const res = context.switchToHttp().getResponse<Response>();
      res.setHeader('Cache-Control', value ?? 'no-store');
    }
    return next.handle();
  }
}

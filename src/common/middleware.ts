import type { NextFunction, Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { isCloudflareOrLocal } from '../modules/cloudflare/cloudflare-ips.js';

/** Correlates logs with Cloudflare: reuses the CF-Ray id when the request came through Cloudflare. */
export function requestId(req: Request, res: Response, next: NextFunction): void {
  const ray = req.get('cf-ray');
  req.requestId = ray && /^[a-zA-Z0-9-]{8,64}$/.test(ray) ? ray : randomUUID();
  res.setHeader('X-Request-Id', req.requestId);
  next();
}

/**
 * Origin lock-down: refuse connections that did not come through Cloudflare, so
 * attackers cannot bypass the WAF/rate limits by hitting the origin IP directly.
 * Prefer also firewalling the origin or using Cloudflare Tunnel; this is a backstop.
 */
export function cloudflareOnly(req: Request, res: Response, next: NextFunction): void {
  if (isCloudflareOrLocal(req.socket.remoteAddress)) return next();
  res.status(403).json({ statusCode: 403, error: 'Forbidden', message: 'Direct origin access is not allowed' });
}

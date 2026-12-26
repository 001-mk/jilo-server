import type { RequestHandler, Response } from 'express';
import { outageHeaders, unavailable } from './outage-page.js';

export function showUnavailable(res: Response) {
  res.set(outageHeaders);
  res.status(503).type('html').send(unavailable);
}

export function serverPage(ready: () => Promise<unknown>, storefront: string): RequestHandler {
  return async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      await ready();
    } catch {
      return showUnavailable(res);
    }
    res.redirect(302, storefront);
  };
}

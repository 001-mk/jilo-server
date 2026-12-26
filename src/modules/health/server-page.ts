import { requestsJson, statusHeaders, statusPage } from './status-page.js';
import type { RequestHandler, Response } from 'express';
import { outageHeaders, unavailable } from './outage-page.js';

export function showUnavailable(res: Response) {
  res.set(outageHeaders);
  res.status(503).type('html').send(unavailable);
}

export function serverPage(ready: () => Promise<unknown>, prefix: string): RequestHandler {
  return async (req, res) => {
    const started = performance.now();
    try {
      await ready();
    } catch {
      return showUnavailable(res);
    }
    res.vary('Accept');
    if (requestsJson(req.headers.accept)) {
      res.set('Cache-Control', 'no-store');
      res.status(200).json({ status: 'ok' });
      return;
    }
    res.set(statusHeaders);
    res.status(200).send(statusPage(prefix, started));
  };
}

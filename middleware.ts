import { requestsJson, statusHeaders, statusPage } from './src/modules/health/status-page.js';
import { outageHeaders, unavailable } from './src/modules/health/outage-page.js';

// Run independently of the Nest function. Never intercept API routes or the probe itself.
export const config = { matcher: '/', runtime: 'nodejs' };

export default async function middleware(request: Request) {
  const origin = new URL(request.url);
  if (origin.pathname !== '/' || !['GET', 'HEAD'].includes(request.method)) return;

  const fallback = () =>
    new Response(request.method === 'HEAD' ? null : unavailable, {
      status: 503,
      headers: outageHeaders,
    });

  try {
    const prefix = (process.env.API_PREFIX || 'api/v1').replace(/^\/+|\/+$/g, '');
    const probe = new URL(origin.origin);
    probe.pathname = '/' + prefix + '/health/ready';
    const started = performance.now();
    const response = await fetch(probe, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || (await response.json()).status !== 'ok') return fallback();

    const json = requestsJson(request.headers.get('accept') ?? '');
    const headers = json ? { ...statusHeaders, 'Content-Type': 'application/json; charset=utf-8' } : statusHeaders;
    if (request.method === 'HEAD') return new Response(null, { headers });
    return new Response(json ? JSON.stringify({ status: 'ok' }) : statusPage(prefix, started), { headers });
  } catch {
    // Timeouts, invocation errors and non-JSON platform responses must not break the fallback.
    return fallback();
  }
}

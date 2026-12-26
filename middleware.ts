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
    const store = new URL(process.env.WEB_APP_URL ?? '');
    if (
      !['http:', 'https:'].includes(store.protocol) ||
      store.username ||
      store.password ||
      (store.origin === origin.origin && store.pathname === '/')
    ) {
      console.error('Check WEB_APP_URL: expected a separate storefront URL.');
      return fallback();
    }

    const prefix = (process.env.API_PREFIX || 'api/v1').replace(/^\/+|\/+$/g, '');
    const probe = new URL(origin.origin);
    probe.pathname = '/' + prefix + '/health/ready';
    const response = await fetch(probe, {
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || (await response.json()).status !== 'ok') return fallback();

    return new Response(null, {
      status: 302,
      headers: { Location: store.href, 'Cache-Control': 'no-store' },
    });
  } catch {
    // Timeouts, invocation errors and non-JSON platform responses must not break the fallback.
    return fallback();
  }
}

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import middleware, { config } from '../../../middleware.js';

const visit = (path = '/', method = 'GET') => middleware(new Request('https://api.example' + path, { method }));
const probe = vi.fn();

beforeEach(() => {
  vi.stubEnv('WEB_APP_URL', 'http://localhost:3000/');
  vi.stubEnv('API_PREFIX', '/custom/api/');
  vi.stubGlobal('fetch', probe.mockReset());
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('keeps the API and the readiness probe out of routing middleware', async () => {
  expect(config.matcher).toBe('/');
  expect(await visit('/custom/api/health/ready')).toBeUndefined();
  expect(await visit('/', 'POST')).toBeUndefined();
  expect(probe).not.toHaveBeenCalled();
});

it('shows HTML for a failed invocation and shows server details on the same origin after recovery', async () => {
  probe
    .mockResolvedValueOnce(new Response('INTERNAL_FUNCTION_INVOCATION_FAILED', { status: 500 }))
    .mockResolvedValueOnce(Response.json({ status: 'ok', postgres: 'up' }));
  const failed = await visit('/?ignore=1');
  expect(probe.mock.calls[0][0].href).toBe('https://api.example/custom/api/health/ready');
  expect(failed?.status).toBe(503);
  expect(failed?.headers.get('cache-control')).toBe('no-store');
  expect(failed?.headers.get('retry-after')).toBe('10');
  expect(await failed?.text()).toContain('Try again');
  const healthy = await visit();
  expect(healthy?.status).toBe(200);
  expect(healthy?.headers.has('location')).toBe(false);
  expect(healthy?.headers.get('cache-control')).toBe('no-store');
  expect(healthy?.headers.get('content-type')).toContain('text/html');
  const page = await healthy?.text();
  expect(page).toContain('Server online');
  expect(page).toContain('PostgreSQL');
  expect(page).toContain('/custom/api/health/ready');
  expect(page).not.toContain('localhost');
});

it('preserves explicit JSON requests', async () => {
  probe.mockResolvedValueOnce(Response.json({ status: 'ok', postgres: 'up' }));
  const result = await middleware(new Request('https://api.example/', { headers: { Accept: 'application/json' } }));
  expect(result?.headers.get('vary')).toBe('Accept');
  expect(await result?.json()).toEqual({ status: 'ok' });
});

it('handles a stalled function, invalid JSON and a failing readiness check', async () => {
  probe
    .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    .mockResolvedValueOnce(new Response('Not JSON'))
    .mockResolvedValueOnce(Response.json({ status: 'error' }));
  expect((await visit())?.status).toBe(503);
  expect((await visit())?.status).toBe(503);
  expect((await visit('/', 'HEAD'))?.body).toBeNull();
});

it('returns a healthy HEAD response without a body or storefront configuration', async () => {
  vi.stubEnv('WEB_APP_URL', undefined);
  probe.mockResolvedValueOnce(Response.json({ status: 'ok' }));
  const response = await visit('/', 'HEAD');
  expect(response?.status).toBe(200);
  expect(response?.headers.has('location')).toBe(false);
  expect(response?.body).toBeNull();
});

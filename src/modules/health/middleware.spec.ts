import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import middleware, { config } from '../../../middleware.js';

const visit = (path = '/', method = 'GET') => middleware(new Request('https://api.example' + path, { method }));
const probe = vi.fn();

beforeEach(() => {
  vi.stubEnv('WEB_APP_URL', 'https://shop.example/');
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

it('shows HTML for a failed invocation and redirects when the API recovers', async () => {
  probe
    .mockResolvedValueOnce(new Response('INTERNAL_FUNCTION_INVOCATION_FAILED', { status: 500 }))
    .mockResolvedValueOnce(Response.json({ status: 'ok' }));
  const failed = await visit('/?ignore=1');
  expect(probe.mock.calls[0][0].href).toBe('https://api.example/custom/api/health/ready');
  expect(failed?.status).toBe(503);
  expect(failed?.headers.get('cache-control')).toBe('no-store');
  expect(failed?.headers.get('retry-after')).toBe('10');
  expect(await failed?.text()).toContain('Try again');
  const healthy = await visit();
  expect(healthy?.status).toBe(302);
  expect(healthy?.headers.get('location')).toBe('https://shop.example/');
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

it('prevents redirect loops', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('WEB_APP_URL', 'https://api.example/');
  expect((await visit())?.status).toBe(503);
  expect(probe).not.toHaveBeenCalled();
});

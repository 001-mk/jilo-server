import type { Request, Response } from 'express';
import { expect, it, vi } from 'vitest';
import { serverPage } from './server-page.js';

it('shows a temporary retry page only during an outage and returns only the public status after recovery', async () => {
  const ready = vi
    .fn()
    .mockRejectedValueOnce(new Error('private details'))
    .mockResolvedValue({ status: 'ok', postgres: 'up' });
  const handler = serverPage(ready, 'api/v1');
  const res = {
    set: vi.fn(),
    vary: vi.fn(),
    status: vi.fn().mockReturnThis(),
    type: vi.fn().mockReturnThis(),
    send: vi.fn(),
    json: vi.fn(),
  };
  const visit = (accept = 'text/html') =>
    handler({ headers: { accept } } as Request, res as unknown as Response, vi.fn());
  await visit();
  expect(res.status).toHaveBeenCalledWith(503);
  expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'Cache-Control': 'no-store' }));
  expect(res.set).toHaveBeenCalledWith(expect.objectContaining({ 'Retry-After': '10' }));
  expect(res.send).toHaveBeenCalledWith(expect.stringContaining('Try again'));
  expect(res.send).not.toHaveBeenCalledWith(expect.stringContaining('private details'));
  expect(res.json).not.toHaveBeenCalled();

  await visit();
  expect(res.status).toHaveBeenLastCalledWith(200);
  expect(res.send).toHaveBeenLastCalledWith(expect.stringContaining('Server online'));
  await visit('application/json');
  expect(res.json).toHaveBeenCalledWith({ status: 'ok' });
  expect(res.send).toHaveBeenCalledTimes(2);
});

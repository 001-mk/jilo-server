import { describe, expect, it, vi } from 'vitest';
import { DashboardService } from './dashboard.service.js';

type Cached = { cached<T>(key: string, load: () => Promise<T>): Promise<T> };
const make = () => new DashboardService({} as never, {} as never, {} as never) as unknown as Cached;

describe('DashboardService cache', () => {
  it('shares one load between concurrent and repeated callers', async () => {
    const svc = make();
    const load = vi.fn().mockResolvedValue({ n: 1 });
    const [a, b] = await Promise.all([svc.cached('k', load), svc.cached('k', load)]);
    await svc.cached('k', load);
    expect(load).toHaveBeenCalledTimes(1);
    expect(a).toBe(b);
  });

  it('does not cache failures', async () => {
    const svc = make();
    const load = vi.fn().mockRejectedValueOnce(new Error('db busy')).mockResolvedValue('ok');
    await expect(svc.cached('k', load)).rejects.toThrow('db busy');
    await new Promise((r) => setTimeout(r, 0));
    await expect(svc.cached('k', load)).resolves.toBe('ok');
    expect(load).toHaveBeenCalledTimes(2);
  });
});

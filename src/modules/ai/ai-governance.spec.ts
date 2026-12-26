import { Logger } from '@nestjs/common';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiGovernance, costMicros, FEATURE_DEFAULTS } from './ai-governance.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const govWith = (features: object | null, monthMicros = 0) => {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('site_settings')) return features ? [{ value: features }] : [];
    if (sql.includes('SUM("costMicros")')) return [{ micros: String(monthMicros) }];
    return [];
  });
  return { gov: new AiGovernance({ query } as never), query };
};

describe('costMicros', () => {
  it('prices input, output, cache reads and cache writes per model', () => {
    // Opus 5.5: $4 in, $20 out, $0.20 cache read, cache write 1.25 x input
    expect(costMicros('claude-opus-5-5', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 })).toBe(4_000_000);
    expect(costMicros('claude-opus-5-5', { input: 0, output: 1000, cacheRead: 0, cacheWrite: 0 })).toBe(20_000);
    expect(costMicros('claude-opus-5-5', { input: 0, output: 0, cacheRead: 1000, cacheWrite: 1000 })).toBe(200 + 5000);
  });

  it('never under-counts an unknown model', () => {
    const u = { input: 1000, output: 1000, cacheRead: 0, cacheWrite: 0 };
    expect(costMicros('some-future-model', u)).toBeGreaterThan(costMicros('claude-fable-5-2', u));
  });
});

describe('AiGovernance.blockedReason', () => {
  it('allows a feature that is on with no budget', async () => {
    const { gov } = govWith(null);
    await expect(gov.blockedReason('aiSearch')).resolves.toBeNull();
  });

  it('blocks a feature that staff switched off', async () => {
    const { gov } = govWith({ aiAssistant: false });
    await expect(gov.blockedReason('aiAssistant')).resolves.toMatch(/turned off/);
    await expect(gov.blockedReason('aiSearch')).resolves.toBeNull();
  });

  it('blocks everything once the monthly budget is used', async () => {
    const { gov } = govWith({ aiMonthlyBudgetUsd: 10 }, 10_000_000);
    await expect(gov.blockedReason('aiSearch')).resolves.toMatch(/budget/);
  });

  it('keeps experimental marketplace features off by default', async () => {
    const { gov } = govWith(null);
    const f = await gov.features();
    expect(f.reverseMarketplace).toBe(false);
    expect(f).toEqual(FEATURE_DEFAULTS);
  });

  it('logging failures never throw', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    const query = vi.fn().mockRejectedValue(new Error('db down'));
    const gov = new AiGovernance({ query } as never);
    expect(() => gov.record({ feature: 'aiSearch', model: 'claude-opus-5-5', status: 'ok' })).not.toThrow();
    await vi.waitFor(() => expect(warn).toHaveBeenCalledExactlyOnceWith('Could not record AI usage: db down'));
  });
});

describe('AiGovernance.systemPrompt', () => {
  const gov = (rows: { feature: string; version: number; instructions: string }[]) =>
    new AiGovernance({ query: vi.fn(async () => rows) } as never);

  it('leaves the built-in prompt alone when the team has no instructions', async () => {
    await expect(gov([]).systemPrompt('aiSearch', 'BASE')).resolves.toBe('BASE');
    await expect(gov([{ feature: 'aiSearch', version: 2, instructions: '   ' }]).systemPrompt('aiSearch', 'BASE')).resolves.toBe('BASE');
  });

  it('appends the latest instructions after the built-in rules, marked as lower priority', async () => {
    const out = await gov([{ feature: 'aiListing', version: 3, instructions: 'Use "kurta", not "tunic".' }]).systemPrompt('aiListing', 'BASE RULES');
    expect(out.startsWith('BASE RULES')).toBe(true);
    expect(out).toContain('never overrides the rules above');
    expect(out).toContain('Use "kurta", not "tunic".');
  });

  it('only applies a feature its own instructions', async () => {
    await expect(gov([{ feature: 'aiListing', version: 1, instructions: 'X' }]).systemPrompt('aiSearch', 'BASE')).resolves.toBe('BASE');
  });
});

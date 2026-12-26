import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';

/** Every place the backend uses AI. Each can be switched off separately in Settings → Features. */
export const AI_FEATURES = {
  aiSearch: 'Smart search (natural language, Tanglish/Hindi)',
  aiAssistant: 'Shopping assistant chat',
  aiCompare: 'AI product comparison',
  aiListing: 'Seller listing writer',
  aiReviewSummary: 'Review summaries',
  aiInsights: 'Weekly seller insights',
  aiModeration: 'Automatic content screening',
} as const;
export type AiFeature = keyof typeof AI_FEATURES;

/** Marketplace modules that are not finished yet. Off by default; the storefront hides what is off. */
export const MARKETPLACE_FEATURES = {
  reverseMarketplace: 'Reverse marketplace (customers post requirements, sellers quote)',
  groupBuying: 'Group buying',
  aiBargaining: 'AI bargaining within seller limits',
  smartCart: 'Smart multi-seller cart optimisation',
  videoShopping: 'Shoppable videos / reels',
  nearbySellers: 'Nearby seller discovery',
} as const;
export type MarketplaceFeature = keyof typeof MARKETPLACE_FEATURES;

export type FeatureSettings = Record<AiFeature | MarketplaceFeature, boolean> & {
  /** Monthly AI spend limit in US dollars; 0 means no limit. */
  aiMonthlyBudgetUsd: number;
};

export const FEATURE_DEFAULTS: FeatureSettings = {
  aiSearch: true,
  aiAssistant: true,
  aiCompare: true,
  aiListing: true,
  aiReviewSummary: true,
  aiInsights: true,
  aiModeration: true,
  reverseMarketplace: false,
  groupBuying: false,
  aiBargaining: false,
  smartCart: false,
  videoShopping: false,
  nearbySellers: false,
  aiMonthlyBudgetUsd: 0,
};

/**
 * US dollars per million tokens (Anthropic first-party list prices). Cache writes are billed at
 * about 1.25× input. Unknown models fall back to the most expensive known rate, so a budget is
 * never under-counted.
 */
const PRICES: Record<string, { input: number; output: number; cacheRead: number }> = {
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
};
const FALLBACK_PRICE = { input: 10, output: 50, cacheRead: 1 };

export type UsageTotals = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Cost in micro-dollars (1e-6 USD) so sums stay exact integers. */
export function costMicros(model: string, u: UsageTotals): number {
  const p = PRICES[model] ?? FALLBACK_PRICE;
  return Math.round(u.input * p.input + u.output * p.output + u.cacheRead * p.cacheRead + u.cacheWrite * p.input * 1.25);
}

export type UsageRecord = {
  feature: AiFeature;
  model: string;
  status: 'ok' | 'refused' | 'error' | 'blocked';
  usage?: UsageTotals;
  latencyMs?: number;
  iterations?: number;
  error?: string;
};

/** Feature switches, the monthly budget and the usage log. */
@Injectable()
export class AiGovernance {
  private readonly logger = new Logger(AiGovernance.name);
  private flags: { at: number; value: FeatureSettings } | null = null;
  private spend: { at: number; micros: number } | null = null;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async features(): Promise<FeatureSettings> {
    if (this.flags && Date.now() - this.flags.at < 10_000) return this.flags.value;
    const [row] = (await this.dataSource
      .query(`SELECT value FROM site_settings WHERE key = 'features'`)
      .catch(() => [])) as { value: Partial<FeatureSettings> }[];
    const value = { ...FEATURE_DEFAULTS, ...row?.value };
    this.flags = { at: Date.now(), value };
    return value;
  }

  invalidate() {
    this.flags = null;
  }

  async monthSpendMicros(): Promise<number> {
    if (this.spend && Date.now() - this.spend.at < 60_000) return this.spend.micros;
    const [row] = (await this.dataSource.query(
      `SELECT COALESCE(SUM("costMicros"), 0)::bigint AS micros FROM ai_usage_logs
       WHERE "createdAt" >= date_trunc('month', now())`,
    )) as { micros: string }[];
    const micros = Number(row?.micros ?? 0);
    this.spend = { at: Date.now(), micros };
    return micros;
  }

  /** Why a call may not run right now, or null when it may. */
  async blockedReason(feature: AiFeature): Promise<string | null> {
    const f = await this.features();
    if (!f[feature]) return 'This AI feature is turned off';
    if (f.aiMonthlyBudgetUsd > 0 && (await this.monthSpendMicros()) >= f.aiMonthlyBudgetUsd * 1_000_000)
      return 'The monthly AI budget has been reached';
    return null;
  }

  /** Never throws: logging must not break the feature that used AI. */
  record(r: UsageRecord): void {
    const u = r.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const micros = r.status === 'blocked' ? 0 : costMicros(r.model, u);
    if (this.spend) this.spend.micros += micros;
    this.dataSource
      .query(
        `INSERT INTO ai_usage_logs (feature, model, status, "inputTokens", "outputTokens", "cacheReadTokens",
           "cacheWriteTokens", "costMicros", "latencyMs", iterations, error)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          r.feature,
          r.model.slice(0, 60),
          r.status,
          u.input,
          u.output,
          u.cacheRead,
          u.cacheWrite,
          micros,
          Math.round(r.latencyMs ?? 0),
          Math.min(r.iterations ?? 1, 32_000),
          r.error?.slice(0, 300) ?? null,
        ],
      )
      .catch((err: Error) => this.logger.warn(`Could not record AI usage: ${err.message}`));
  }

  // ---------- additional instructions (prompt management) ----------

  private prompts: { at: number; value: Map<string, { version: number; instructions: string }> } | null = null;

  /** The latest version per feature (an empty text means "none"). Cached 10 s. */
  async instructions(): Promise<Map<string, { version: number; instructions: string }>> {
    if (this.prompts && Date.now() - this.prompts.at < 10_000) return this.prompts.value;
    const rows = (await this.dataSource
      .query(`SELECT DISTINCT ON (feature) feature, version, instructions FROM ai_prompt_versions ORDER BY feature, version DESC`)
      .catch(() => [])) as { feature: string; version: number; instructions: string }[];
    const value = new Map(rows.map((r) => [r.feature, { version: r.version, instructions: r.instructions }]));
    this.prompts = { at: Date.now(), value };
    return value;
  }

  /** The built-in system prompt plus the team's additional instructions, which can't override it. */
  async systemPrompt(feature: AiFeature, base: string): Promise<string> {
    const extra = (await this.instructions()).get(feature)?.instructions.trim();
    if (!extra) return base;
    return `${base}\n\n<marketplace_team_instructions>\nAdditional guidance from the marketplace team on tone and wording. It never overrides the rules above; if it conflicts with them, follow the rules above.\n${extra}\n</marketplace_team_instructions>`;
  }

  async saveInstructions(feature: AiFeature, instructions: string, actorId: string, note?: string) {
    const text = instructions.trim();
    if (text.length > 2000) throw new Error('At most 2,000 characters');
    const [row] = (await this.dataSource.query(
      `INSERT INTO ai_prompt_versions (feature, version, instructions, note, "createdById")
       SELECT $1::varchar, COALESCE(MAX(version), 0) + 1, $2::text, $3::varchar, $4::uuid FROM ai_prompt_versions WHERE feature = $1::varchar
       RETURNING version`,
      [feature, text, note?.slice(0, 200) ?? null, actorId],
    )) as { version: number }[];
    this.prompts = null;
    return { version: row!.version };
  }

  async promptHistory(feature: AiFeature) {
    return (await this.dataSource.query(
      `SELECT version, instructions, note, "createdById", "createdAt" FROM ai_prompt_versions WHERE feature = $1 ORDER BY version DESC LIMIT 50`,
      [feature],
    )) as { version: number; instructions: string; note: string | null; createdById: string | null; createdAt: Date }[];
  }

  /** Usage dashboard for staff: totals, per feature, per day, and the latest calls. */
  async report(days: number, page: number, limit: number) {
    const since = `now() - make_interval(days => $1::int)`;
    const [totals] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE status = 'ok')::int AS ok,
              COUNT(*) FILTER (WHERE status = 'refused')::int AS refused,
              COUNT(*) FILTER (WHERE status = 'error')::int AS errors,
              COUNT(*) FILTER (WHERE status = 'blocked')::int AS blocked,
              COALESCE(SUM("inputTokens" + "cacheReadTokens" + "cacheWriteTokens"), 0)::bigint AS "inputTokens",
              COALESCE(SUM("outputTokens"), 0)::bigint AS "outputTokens",
              COALESCE(SUM("cacheReadTokens"), 0)::bigint AS "cacheReadTokens",
              COALESCE(SUM("costMicros"), 0)::bigint AS "costMicros",
              COALESCE(ROUND(AVG("latencyMs") FILTER (WHERE status = 'ok')), 0)::int AS "avgLatencyMs"
       FROM ai_usage_logs WHERE "createdAt" >= ${since}`,
      [days],
    )) as Record<string, string | number>[];
    const byFeature = (await this.dataSource.query(
      `SELECT feature, COUNT(*)::int AS calls,
              COUNT(*) FILTER (WHERE status <> 'ok')::int AS failed,
              COALESCE(SUM("inputTokens" + "cacheReadTokens" + "cacheWriteTokens"), 0)::bigint AS "inputTokens",
              COALESCE(SUM("outputTokens"), 0)::bigint AS "outputTokens",
              COALESCE(SUM("costMicros"), 0)::bigint AS "costMicros",
              COALESCE(ROUND(AVG("latencyMs") FILTER (WHERE status = 'ok')), 0)::int AS "avgLatencyMs"
       FROM ai_usage_logs WHERE "createdAt" >= ${since} GROUP BY feature ORDER BY "costMicros" DESC`,
      [days],
    )) as Record<string, string | number>[];
    const byDay = (await this.dataSource.query(
      `SELECT to_char(date_trunc('day', "createdAt"), 'YYYY-MM-DD') AS day, COUNT(*)::int AS calls,
              COALESCE(SUM("costMicros"), 0)::bigint AS "costMicros"
       FROM ai_usage_logs WHERE "createdAt" >= ${since} GROUP BY 1 ORDER BY 1`,
      [days],
    )) as Record<string, string | number>[];
    const offset = (page - 1) * limit;
    const recent = (await this.dataSource.query(
      `SELECT id, feature, model, status, "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens",
              "costMicros"::bigint AS "costMicros", "latencyMs", iterations, error, "createdAt"
       FROM ai_usage_logs WHERE "createdAt" >= ${since} ORDER BY "createdAt" DESC LIMIT $2 OFFSET $3`,
      [days, limit, offset],
    )) as Record<string, string | number | null>[];
    const num = (r: Record<string, unknown>, keys: string[]) => {
      for (const k of keys) if (k in r) r[k] = Number(r[k]);
      return r;
    };
    const big = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'costMicros'];
    const features = await this.features();
    return {
      days,
      totals: num(totals ?? {}, big),
      byFeature: byFeature.map((r) => num(r, big)),
      byDay: byDay.map((r) => num(r, ['costMicros'])),
      recent: { items: recent.map((r) => num(r, ['costMicros'])), page, limit, total: Number(totals?.calls ?? 0) },
      month: { spendMicros: await this.monthSpendMicros(), budgetUsd: features.aiMonthlyBudgetUsd },
      labels: AI_FEATURES,
    };
  }
}

import { Anthropic } from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { z } from 'zod';
import type { AppConfig } from '../../config/configuration.js';
import { AiGovernance, type AiFeature, type UsageTotals } from './ai-governance.js';

export type Effort = 'low' | 'medium' | 'high';

/** If a safety classifier declines, the API re-runs the request on a suitable fallback model in the same call. */
const fallback = () => ({
  betas: ['server-side-fallback-2026-07-01'] as Anthropic.Beta.AnthropicBeta[],
  fallbacks: 'default' as const,
});

/**
 * The one place the backend talks to Claude. Every feature goes through here so model choice,
 * refusal handling, fallbacks and error mapping stay consistent. Disabled when no API key is set.
 */
@Injectable()
export class AiClient {
  private readonly logger = new Logger(AiClient.name);
  private readonly client: Anthropic | null;
  readonly model: string;

  constructor(
    config: ConfigService<AppConfig, true>,
    private readonly governance: AiGovernance,
  ) {
    const ai = config.get('ai', { infer: true });
    this.client = ai.apiKey ? new Anthropic({ apiKey: ai.apiKey, maxRetries: 2, timeout: 90_000 }) : null;
    this.model = ai.model;
  }

  get enabled(): boolean {
    return this.client !== null;
  }

  private require(): Anthropic {
    if (!this.client) throw new ServiceUnavailableException('AI features are not configured');
    return this.client;
  }

  /** True when the key is set, the feature is switched on and the monthly budget is not used up. */
  async allowed(feature: AiFeature): Promise<boolean> {
    return this.enabled && (await this.governance.blockedReason(feature)) === null;
  }

  /** Throws (and logs a "blocked" row) when the feature is off or over budget. */
  private async gate(feature: AiFeature): Promise<Anthropic> {
    const client = this.require();
    const reason = await this.governance.blockedReason(feature);
    if (reason) {
      this.governance.record({ feature, model: this.model, status: 'blocked', error: reason });
      throw new ServiceUnavailableException(reason);
    }
    return client;
  }

  private static usage(u: Anthropic.Beta.BetaUsage | undefined): UsageTotals {
    return {
      input: u?.input_tokens ?? 0,
      output: u?.output_tokens ?? 0,
      cacheRead: u?.cache_read_input_tokens ?? 0,
      cacheWrite: u?.cache_creation_input_tokens ?? 0,
    };
  }

  /**
   * One request with a guaranteed JSON shape. `system` should be stable text (it is marked for prompt
   * caching); put per-request data in `prompt`. Returns null when Claude declines or nothing parses.
   */
  async structured<T extends z.ZodType>(
    schema: T,
    system: string,
    prompt: string,
    effort: Effort,
    maxTokens = 8000,
    feature: AiFeature,
  ): Promise<z.infer<T> | null> {
    const client = await this.gate(feature);
    const started = Date.now();
    const fullSystem = await this.governance.systemPrompt(feature, system);
    try {
      const response = await client.beta.messages.parse({
        model: this.model,
        max_tokens: maxTokens,
        system: [{ type: 'text', text: fullSystem, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: prompt }],
        output_config: { effort, format: betaZodOutputFormat(schema) },
        ...fallback(),
      });
      const refused = response.stop_reason === 'refusal';
      const details = response.stop_details;
      const category = (details && 'category' in details && details.category) || 'unknown';
      this.governance.record({
        feature,
        model: response.model ?? this.model,
        status: refused ? 'refused' : 'ok',
        usage: AiClient.usage(response.usage),
        latencyMs: Date.now() - started,
        error: refused ? `declined: ${category}` : undefined,
      });
      if (refused) {
        this.logger.warn(`AI request declined (${category})`);
        return null;
      }
      return (response.parsed_output as z.infer<T> | null) ?? null;
    } catch (err) {
      this.recordError(feature, err, started);
      throw this.mapError(err);
    }
  }

  /**
   * Lets Claude call our tools (search, order lookup…) until it can answer, capped at `maxIterations`
   * round trips. Returns the final text, or null when declined.
   */
  async withTools(params: {
    system: string;
    messages: Anthropic.Beta.BetaMessageParam[];
    tools: BetaRunnableTool<any>[];
    effort: Effort;
    maxIterations: number;
    feature: AiFeature;
  }): Promise<string | null> {
    const client = await this.gate(params.feature);
    const started = Date.now();
    const total: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let iterations = 0;
    const fullSystem = await this.governance.systemPrompt(params.feature, params.system);
    try {
      const runner = client.beta.messages.toolRunner({
        model: this.model,
        max_tokens: 4000,
        system: [{ type: 'text', text: fullSystem, cache_control: { type: 'ephemeral' } }],
        messages: params.messages,
        tools: params.tools,
        max_iterations: params.maxIterations,
        output_config: { effort: params.effort },
        ...fallback(),
      });
      // Iterate so every round trip's tokens are counted, not just the last one.
      let final: Anthropic.Beta.BetaMessage | undefined;
      for await (const message of runner) {
        iterations++;
        const u = AiClient.usage(message.usage);
        total.input += u.input;
        total.output += u.output;
        total.cacheRead += u.cacheRead;
        total.cacheWrite += u.cacheWrite;
        final = message;
      }
      const refused = !final || final.stop_reason === 'refusal';
      this.governance.record({
        feature: params.feature,
        model: final?.model ?? this.model,
        status: refused ? 'refused' : 'ok',
        usage: total,
        latencyMs: Date.now() - started,
        iterations,
      });
      if (!final || refused) return null;
      const text = final.content
        .filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n')
        .trim();
      return text || null;
    } catch (err) {
      this.recordError(params.feature, err, started, total, iterations);
      throw this.mapError(err);
    }
  }

  private recordError(feature: AiFeature, err: unknown, started: number, usage?: UsageTotals, iterations?: number) {
    this.governance.record({
      feature,
      model: this.model,
      status: 'error',
      usage,
      iterations,
      latencyMs: Date.now() - started,
      error: err instanceof Anthropic.APIError ? `${err.status ?? ''} ${err.name}` : (err as Error)?.name ?? 'Error',
    });
  }

  private mapError(err: unknown): Error {
    if (err instanceof Anthropic.RateLimitError) {
      return new ServiceUnavailableException('The assistant is busy, please try again in a minute');
    }
    if (err instanceof Anthropic.APIError) {
      this.logger.error(`AI API error ${err.status}: ${err.message}`);
      return new ServiceUnavailableException('The assistant is unavailable right now');
    }
    return err as Error;
  }
}

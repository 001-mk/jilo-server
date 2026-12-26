import { BadRequestException, Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Put, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, Public, Roles } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { EdgeCache } from '../infra/cache-control.js';
import { AiClient } from './ai-client.service.js';
import { LISTING_SYSTEM, SUMMARY_SYSTEM } from './prompts.js';
import { SYSTEM as INSIGHTS_SYSTEM } from './insights.service.js';
import { SYSTEM as MODERATION_SYSTEM } from './moderation.service.js';
import { ASSISTANT_SYSTEM, COMPARE_SYSTEM, SEARCH_SYSTEM } from './shopping.service.js';
import {
  AI_FEATURES,
  AiGovernance,
  FEATURE_DEFAULTS,
  MARKETPLACE_FEATURES,
  type AiFeature,
  type FeatureSettings,
} from './ai-governance.js';

class UsageQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ default: 30, minimum: 1, maximum: 365 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  days = 30;
}

/** Every switch is optional so the page can save one at a time. */
class FeaturesDto implements Partial<FeatureSettings> {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiSearch?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiAssistant?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiCompare?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiListing?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiReviewSummary?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiInsights?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiModeration?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() reverseMarketplace?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() groupBuying?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() aiBargaining?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() smartCart?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() videoShopping?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() nearbySellers?: boolean;
  @ApiPropertyOptional({ description: 'US dollars per calendar month; 0 = no limit' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1_000_000)
  aiMonthlyBudgetUsd?: number;
}

@ApiTags('ai')
@Controller()
export class FeaturesPublicController {
  constructor(
    private readonly governance: AiGovernance,
    private readonly ai: AiClient,
  ) {}

  /** What the storefront may show. AI features read as off when the API key is missing. */
  @Public()
  @EdgeCache(30, 60)
  @Get('features')
  async features() {
    const f = await this.governance.features();
    const out: Record<string, boolean> = {};
    for (const k of Object.keys(AI_FEATURES)) out[k] = this.ai.enabled && f[k as keyof typeof AI_FEATURES];
    for (const k of Object.keys(MARKETPLACE_FEATURES)) out[k] = f[k as keyof typeof MARKETPLACE_FEATURES];
    return out;
  }
}

@ApiTags('admin / ai')
@Roles(...STAFF_ROLES)
@Controller('admin')
export class AiAdminController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly governance: AiGovernance,
    private readonly ai: AiClient,
    private readonly audit: AuditService,
  ) {}

  @Can('settings.manage', 'platform.view')
  @Get('ai/usage')
  usage(@Query() q: UsageQueryDto) {
    return this.governance.report(q.days, q.page, q.limit);
  }

  @Can('settings.manage', 'platform.view')
  @Get('features')
  async features() {
    return {
      values: await this.governance.features(),
      ai: AI_FEATURES,
      marketplace: MARKETPLACE_FEATURES,
      aiConfigured: this.ai.enabled,
      model: this.ai.model,
    };
  }

  @Can('settings.manage')
  @Put('features')
  async save(@CurrentUser() user: AuthUser, @Body() dto: FeaturesDto) {
    const current = await this.governance.features();
    const next: FeatureSettings = { ...FEATURE_DEFAULTS, ...current };
    const changed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(dto) as [keyof FeatureSettings, never][]) {
      if (v === undefined || !(k in FEATURE_DEFAULTS)) continue;
      if (next[k] !== v) changed[k] = v;
      next[k] = v;
    }
    await this.dataSource.query(
      `INSERT INTO site_settings (key, value, "updatedById", "updatedAt") VALUES ('features', $1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedById" = EXCLUDED."updatedById", "updatedAt" = now()`,
      [JSON.stringify(next), user.id],
    );
    this.governance.invalidate();
    if (Object.keys(changed).length)
      this.audit.record({
        action: 'site.features_updated',
        entityType: 'site_settings',
        entityId: 'features',
        metadata: { by: user.id, changed },
      });
    return this.features();
  }
}

// ---------- prompt management ----------

/** The built-in instructions of each feature, shown read-only next to the team's additions. */
const BUILT_IN: Record<AiFeature, string> = {
  aiSearch: SEARCH_SYSTEM,
  aiAssistant: ASSISTANT_SYSTEM('{store name}', '{store policies: return window, delivery, payment options}'),
  aiCompare: COMPARE_SYSTEM,
  aiListing: LISTING_SYSTEM,
  aiReviewSummary: SUMMARY_SYSTEM,
  aiInsights: INSIGHTS_SYSTEM,
  aiModeration: MODERATION_SYSTEM,
};
const FEATURE_KEYS = Object.keys(AI_FEATURES) as AiFeature[];

class InstructionsDto {
  @ApiProperty({ description: 'Up to 2,000 characters; empty clears them' }) @IsString() @MaxLength(2000) instructions: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) note?: string;
}

// ---------- recommendation analytics ----------

export const REC_SURFACES = {
  pdp_linked: 'Product page: linked products',
  pdp_brand: 'Product page: same brand',
  pdp_seller: 'Product page: more from this seller',
  pdp_similar: 'Product page: similar items',
  other_sellers: 'Product page: other sellers of this item',
  smart_search: 'AI smart search results',
  assistant: 'Shopping assistant suggestions',
  recently_viewed: 'Home: recently viewed',
} as const;
const SURFACE_KEYS = Object.keys(REC_SURFACES);

class RecEventDto {
  @ApiProperty({ enum: SURFACE_KEYS }) @IsIn(SURFACE_KEYS) surface: string;
  @ApiProperty({ enum: ['view', 'click'] }) @IsIn(['view', 'click']) type: 'view' | 'click';
}
class RecEventsDto {
  @ApiProperty({ type: [RecEventDto] }) @IsArray() @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => RecEventDto) events: RecEventDto[];
}

@ApiTags('ai')
@Controller()
export class RecommendationEventsController {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Anonymous, aggregated counts only (no user or product is stored). */
  @Public()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('events/recs')
  async record(@Body() dto: RecEventsDto) {
    const counts = new Map<string, { views: number; clicks: number }>();
    for (const e of dto.events) {
      const c = counts.get(e.surface) ?? { views: 0, clicks: 0 };
      if (e.type === 'view') c.views = Math.min(c.views + 1, 5);
      else c.clicks = Math.min(c.clicks + 1, 5);
      counts.set(e.surface, c);
    }
    if (!counts.size) return;
    const surfaces = [...counts.keys()];
    await this.dataSource.query(
      `INSERT INTO rec_daily_stats (surface, day, views, clicks)
       SELECT s, (now() AT TIME ZONE 'Asia/Kolkata')::date, v, c FROM unnest($1::text[], $2::int[], $3::int[]) AS x(s, v, c)
       ON CONFLICT (surface, day) DO UPDATE SET views = rec_daily_stats.views + EXCLUDED.views, clicks = rec_daily_stats.clicks + EXCLUDED.clicks`,
      [surfaces, surfaces.map((k) => counts.get(k)!.views), surfaces.map((k) => counts.get(k)!.clicks)],
    );
  }
}

@ApiTags('admin / ai')
@Roles(...STAFF_ROLES)
@Controller('admin/ai')
export class AiPromptsController {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly governance: AiGovernance,
    private readonly audit: AuditService,
  ) {}

  @Can('settings.manage', 'platform.view')
  @Get('prompts')
  async prompts() {
    const current = await this.governance.instructions();
    return FEATURE_KEYS.map((f) => ({
      feature: f,
      label: AI_FEATURES[f],
      builtIn: BUILT_IN[f],
      version: current.get(f)?.version ?? 0,
      instructions: current.get(f)?.instructions ?? '',
    }));
  }

  @Can('settings.manage', 'platform.view')
  @Get('prompts/:feature/history')
  history(@Param('feature') feature: string) {
    if (!FEATURE_KEYS.includes(feature as AiFeature)) throw new BadRequestException('Unknown AI feature');
    return this.governance.promptHistory(feature as AiFeature);
  }

  @Can('settings.manage')
  @Put('prompts/:feature')
  async save(@CurrentUser() user: AuthUser, @Param('feature') feature: string, @Body() dto: InstructionsDto) {
    if (!FEATURE_KEYS.includes(feature as AiFeature)) throw new BadRequestException('Unknown AI feature');
    const r = await this.governance.saveInstructions(feature as AiFeature, dto.instructions, user.id, dto.note);
    this.audit.record({ action: 'ai.instructions_updated', entityType: 'ai_prompt', entityId: feature, metadata: { by: user.id, version: r.version, length: dto.instructions.trim().length } });
    return r;
  }

  @Can('settings.manage', 'platform.view')
  @Get('recommendations')
  async recommendations(@Query() q: UsageQueryDto) {
    const rows = (await this.dataSource.query(
      `SELECT surface, COALESCE(SUM(views), 0)::int AS views, COALESCE(SUM(clicks), 0)::int AS clicks
       FROM rec_daily_stats WHERE day > (now() AT TIME ZONE 'Asia/Kolkata')::date - $1::int GROUP BY surface ORDER BY views DESC`,
      [q.days],
    )) as { surface: string; views: number; clicks: number }[];
    return { days: q.days, surfaces: rows.map((r) => ({ ...r, label: REC_SURFACES[r.surface as keyof typeof REC_SURFACES] ?? r.surface, ctr: r.views ? Math.round((r.clicks / r.views) * 1000) / 10 : 0 })) };
  }
}

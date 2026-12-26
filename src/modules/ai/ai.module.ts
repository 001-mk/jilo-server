import {
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  ServiceUnavailableException,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { DataSource } from 'typeorm';
import { z } from 'zod';
import { AiClient } from './ai-client.service.js';
import { LISTING_SYSTEM, SUMMARY_SYSTEM } from './prompts.js';
import { AiAdminController, AiPromptsController, FeaturesPublicController, RecommendationEventsController } from './ai-admin.controller.js';
import { AI_FEATURES, AiGovernance, type AiFeature } from './ai-governance.js';
import { CurrentUser, CurrentVendor, OptionalUser, Public, Roles, Can } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { AnalyticsModule } from '../analytics/analytics.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { InsightsService } from './insights.service.js';
import { ModerationService, type FlagEntity } from './moderation.service.js';
import { ShoppingAiService } from './shopping.service.js';
import { Type } from 'class-transformer';
import { trim } from '../auth/dto/auth.dto.js';
import { EdgeCache } from '../infra/cache-control.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

// ---------- output schemas (structured outputs: the API guarantees this shape) ----------

const ListingDraft = z.object({
  name: z.string().describe('Product title, at most 120 characters, no ALL CAPS, no emoji'),
  shortDescription: z.string().describe('One or two sentences for listing cards, at most 300 characters'),
  description: z
    .string()
    .describe('Plain-text description with short paragraphs and "- " bullet lists, 400-2500 characters'),
  tags: z.array(z.string()).describe('5-12 lowercase search keywords, each 1-3 words'),
  suggestedHsnCode: z.string().nullable().describe('Most likely 4-digit HSN heading for Indian GST, or null if unsure'),
  missingInfo: z
    .array(z.string())
    .describe("Facts a shopper would want that the seller's notes don't give (e.g. weight, material)"),
});
export type ListingDraft = z.infer<typeof ListingDraft>;

const ReviewSummary = z.object({
  summary: z.string().describe('2-3 neutral sentences on what reviewers say overall, at most 400 characters'),
  pros: z.array(z.string()).describe('Up to 4 things reviewers repeatedly like, each under 60 characters'),
  cons: z.array(z.string()).describe('Up to 4 repeated complaints, each under 60 characters; empty if none'),
});



/** At least this many published reviews before a summary is worth showing. */
const MIN_REVIEWS = 5;
/** Regenerate once this many new reviews have arrived since the last summary. */
const REFRESH_AFTER_NEW = 5;
const MAX_REVIEWS_IN_PROMPT = 80;
const BATCH_PER_RUN = 40;

@Injectable()
export class AiService {
  private readonly logger = new Logger(AiService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ai: AiClient,
  ) {}

  get enabled() {
    return this.ai.enabled;
  }

  async draftListing(vendorId: string, input: ListingInput): Promise<ListingDraft> {
    const [store] = (await this.dataSource.query('SELECT "storeName" FROM vendors WHERE id = $1', [vendorId])) as {
      storeName: string;
    }[];
    const prompt = [
      `Store: ${store?.storeName ?? 'unknown'}`,
      input.category ? `Category: ${input.category}` : '',
      input.brand ? `Brand: ${input.brand}` : '',
      input.currentName ? `Current title: ${input.currentName}` : '',
      '<seller_notes>',
      input.notes,
      '</seller_notes>',
      'Write the listing.',
    ]
      .filter(Boolean)
      .join('\n');
    const draft = await this.ai.structured(ListingDraft, LISTING_SYSTEM, prompt, 'medium', 8000, 'aiListing');
    if (!draft)
      throw new UnprocessableEntityException("The assistant couldn't write this listing. Please rephrase your notes.");
    return {
      ...draft,
      name: draft.name.slice(0, 200),
      shortDescription: draft.shortDescription.slice(0, 500),
      description: draft.description.slice(0, 10_000),
      tags: [...new Set(draft.tags.map((t) => t.trim().toLowerCase().slice(0, 30)).filter(Boolean))].slice(0, 20),
      suggestedHsnCode:
        draft.suggestedHsnCode && /^\d{4}(\d{2}){0,2}$/.test(draft.suggestedHsnCode) ? draft.suggestedHsnCode : null,
    };
  }

  async reviewSummary(productId: string) {
    const [row] = (await this.dataSource.query(
      `SELECT summary, pros, cons, "reviewCount", "generatedAt" FROM product_review_summaries WHERE "productId" = $1`,
      [productId],
    )) as { summary: string; pros: string[]; cons: string[]; reviewCount: number; generatedAt: Date }[];
    return row ?? null;
  }

  /**
   * Summaries are generated in the background, never on a shopper's request: page views cost
   * nothing and stay fast. A product is (re)summarised once it has MIN_REVIEWS published reviews
   * and again after REFRESH_AFTER_NEW more.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'review-summaries' })
  async refreshReviewSummaries(): Promise<void> {
    if (!(await this.ai.allowed('aiReviewSummary'))) return;
    const due = (await this.dataSource.query(
      `SELECT p.id, p.name, COUNT(r.id)::int AS reviews
         FROM products p
         JOIN reviews r ON r."productId" = p.id AND r.status = 'published'
         LEFT JOIN product_review_summaries s ON s."productId" = p.id
        WHERE p.status = 'active'
        GROUP BY p.id, s."reviewCount"
       HAVING COUNT(r.id) >= $1 AND (s."reviewCount" IS NULL OR COUNT(r.id) >= s."reviewCount" + $2)
        ORDER BY COUNT(r.id) DESC
        LIMIT $3`,
      [MIN_REVIEWS, REFRESH_AFTER_NEW, BATCH_PER_RUN],
    )) as { id: string; name: string; reviews: number }[];
    let done = 0;
    for (const product of due) {
      try {
        const reviews = (await this.dataSource.query(
          `SELECT rating, title, comment FROM reviews WHERE "productId" = $1 AND status = 'published' ORDER BY "createdAt" DESC LIMIT $2`,
          [product.id, MAX_REVIEWS_IN_PROMPT],
        )) as { rating: number; title: string | null; comment: string }[];
        const prompt = [
          `Product: ${product.name}`,
          `${product.reviews} published reviews; the ${reviews.length} most recent follow.`,
          '<reviews>',
          ...reviews.map((r) => `<review rating="${r.rating}">${r.title ? `${r.title}. ` : ''}${r.comment}</review>`),
          '</reviews>',
        ].join('\n');
        const result = await this.ai.structured(ReviewSummary, SUMMARY_SYSTEM, prompt, 'low', 8000, 'aiReviewSummary');
        if (!result) continue;
        await this.dataSource.query(
          `INSERT INTO product_review_summaries ("productId", summary, pros, cons, "reviewCount", "generatedAt")
           VALUES ($1, $2, $3, $4, $5, now())
           ON CONFLICT ("productId") DO UPDATE SET summary = $2, pros = $3, cons = $4, "reviewCount" = $5, "generatedAt" = now()`,
          [
            product.id,
            result.summary.slice(0, 600),
            JSON.stringify(result.pros.slice(0, 4)),
            JSON.stringify(result.cons.slice(0, 4)),
            product.reviews,
          ],
        );
        done++;
      } catch (err) {
        this.logger.warn(`Review summary for ${product.id} failed: ${(err as Error).message}`);
        if (err instanceof ServiceUnavailableException) break; // rate limited / outage: try next hour
      }
    }
    if (done) this.logger.log(`Generated ${done} review summaries`);
  }
}

class ListingInput {
  @ApiProperty({ description: 'Whatever the seller knows: what it is, size, material, ingredients, use…' })
  @trim()
  @IsString()
  @Length(20, 4000)
  notes: string;

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) category?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(80) brand?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(200) currentName?: string;
}

@ApiTags('ai')
@Controller()
export class AiController {
  constructor(
    private readonly ai: AiService,
    private readonly governance: AiGovernance,
  ) {}

  /** Whether AI is configured, and which AI features staff have switched on (budget included). */
  @Public()
  @EdgeCache(30, 60)
  @Get('ai/status')
  async status() {
    if (!this.ai.enabled) return { enabled: false, features: {} };
    const features: Record<string, boolean> = {};
    for (const k of Object.keys(AI_FEATURES) as AiFeature[]) features[k] = (await this.governance.blockedReason(k)) === null;
    return { enabled: true, features };
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Throttle({ default: { limit: 30, ttl: 60 * 60_000 } })
  @Can('store.products')
  @Post('vendor/ai/listing')
  draft(@CurrentVendor() vendor: VendorContext, @Body() dto: ListingInput) {
    return this.ai.draftListing(vendor.id, dto);
  }

  @Public()
  @EdgeCache(600)
  @Get('products/:productId/review-summary')
  summary(@Param('productId', ParseUUIDPipe) productId: string) {
    return this.ai.reviewSummary(productId).then((s) => s ?? { summary: null });
  }
}

class SmartSearchDto {
  @ApiProperty({ example: 'gift for mom under 1000, not spicy' }) @trim() @IsString() @Length(3, 200) query: string;
}
class CompareDto {
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(4)
  @IsUUID('all', { each: true })
  productIds: string[];
}
class ChatTurnDto {
  @ApiProperty({ enum: ['user', 'assistant'] }) @IsIn(['user', 'assistant']) role: 'user' | 'assistant';
  @ApiProperty() @IsString() @Length(1, 2000) content: string;
}
class AssistantDto {
  @ApiProperty({ type: [ChatTurnDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => ChatTurnDto)
  messages: ChatTurnDto[];
}
class FlagQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['open', 'resolved'] }) @IsOptional() @IsIn(['open', 'resolved']) state?:
    'open' | 'resolved';
  @ApiPropertyOptional({ enum: ['review', 'question', 'product'] })
  @IsOptional()
  @IsIn(['review', 'question', 'product'])
  type?: FlagEntity;
}
class ResolveFlagDto {
  @ApiProperty({ enum: ['dismiss', 'hide'] }) @IsIn(['dismiss', 'hide']) action: 'dismiss' | 'hide';
}

@ApiTags('ai')
@Controller()
export class ShoppingAiController {
  constructor(
    private readonly shopping: ShoppingAiService,
    private readonly moderation: ModerationService,
    private readonly insights: InsightsService,
  ) {}

  /** Natural-language search → filters + results. Identical searches are cached for 10 minutes. */
  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('ai/search')
  search(@Body() dto: SmartSearchDto) {
    return this.shopping.smartSearch(dto.query);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('ai/compare')
  compare(@Body() dto: CompareDto) {
    return this.shopping.compare(dto.productIds);
  }

  /** Shopping assistant chat; signed-in shoppers can also ask about their orders. */
  @Public()
  @Throttle({ default: { limit: 15, ttl: 60_000 } })
  @Post('ai/assistant')
  assistant(@Body() dto: AssistantDto, @OptionalUser() user: AuthUser | undefined) {
    return this.shopping.assistant(
      dto.messages,
      user?.role === Role.CUSTOMER || user?.role === Role.VENDOR ? user.id : undefined,
    );
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Get('admin/moderation')
  flags(@Query() q: FlagQueryDto) {
    return this.moderation.list(q);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Get('admin/moderation/count')
  flagCount() {
    return this.moderation.openCount();
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Post('admin/moderation/:id/resolve')
  resolve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ResolveFlagDto, @CurrentUser() user: AuthUser) {
    return this.moderation.resolve(id, dto.action, user.id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.analytics')
  @Get('vendor/insights')
  latestInsights(@CurrentVendor() vendor: VendorContext) {
    return this.insights.latest(vendor.id).then((i) => i ?? { headline: null });
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Throttle({ default: { limit: 3, ttl: 60 * 60_000 } })
  @Can('store.analytics')
  @Post('vendor/insights/refresh')
  refreshInsights(@CurrentVendor() vendor: VendorContext) {
    return this.insights.refresh(vendor.id);
  }
}

@Module({
  imports: [AnalyticsModule, CatalogModule],
  controllers: [AiController, ShoppingAiController, AiAdminController, FeaturesPublicController, AiPromptsController, RecommendationEventsController],
  providers: [AiGovernance, AiClient, AiService, ShoppingAiService, ModerationService, InsightsService, ApprovedVendorGuard],
})
export class AiModule {}

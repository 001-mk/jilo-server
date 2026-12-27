import {
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  Logger,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { LessThan, MoreThan, Repository } from 'typeorm';
import { CurrentUser } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { ProductsService } from '../catalog/products.service.js';
import { DealAlerts, DealAlertsController } from './deal-alerts.js';
import { BrowsingHistory } from './browsing-history.entity.js';

const RETENTION_DAYS = 90;
const MAX_ENTRIES = 50;

@Injectable()
export class HistoryService {
  private readonly logger = new Logger(HistoryService.name);

  constructor(
    @InjectRepository(BrowsingHistory) private readonly history: Repository<BrowsingHistory>,
    private readonly products: ProductsService,
  ) {}

  async list(userId: string) {
    const entries = await this.history.find({
      where: { userId, viewedAt: MoreThan(new Date(Date.now() - RETENTION_DAYS * 86_400_000)) },
      order: { viewedAt: 'DESC' },
      take: MAX_ENTRIES,
    });
    const products = await this.products.findSellableProducts(entries.map((e) => e.productId));
    return entries
      .filter((e) => products.has(e.productId))
      .map((e) => {
        const p = products.get(e.productId)!;
        return {
          productId: e.productId,
          vendorId: p.vendorId,
          viewedAt: e.viewedAt,
          name: p.name,
          slug: p.slug,
          imageUrl: p.images[0]?.url ?? null,
          minPrice: p.minPrice,
          ...(p.specs?.market_department ? { specs: p.specs } : {}),
        };
      });
  }

  async record(userId: string, productId: string) {
    if (!(await this.products.findSellableProducts([productId])).has(productId)) return;
    await this.history.upsert({ userId, productId, viewedAt: new Date() }, { conflictPaths: ['userId', 'productId'] });
  }

  async remove(userId: string, productId: string) {
    await this.history.delete({ userId, productId });
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM, { name: 'purge-browsing-history' })
  async purgeOld(): Promise<void> {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { affected } = await this.history.delete({ viewedAt: LessThan(cutoff) });
    await this.history.query('DELETE FROM viewed_deal_receipts WHERE "sentAt" < $1', [cutoff]);
    if (affected) this.logger.log(`Purged ${affected} browsing history rows`);
  }
}

@ApiTags('history')
@Controller('history')
export class HistoryController {
  constructor(private readonly history: HistoryService) {}

  @Get()
  list(@CurrentUser() user: AuthUser) {
    return this.history.list(user.id);
  }

  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post(':productId')
  record(@CurrentUser() user: AuthUser, @Param('productId', ParseUUIDPipe) productId: string) {
    return this.history.record(user.id, productId);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':productId')
  remove(@CurrentUser() user: AuthUser, @Param('productId', ParseUUIDPipe) productId: string) {
    return this.history.remove(user.id, productId);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([BrowsingHistory]), CatalogModule],
  controllers: [HistoryController, DealAlertsController],
  providers: [HistoryService, DealAlerts],
})
export class HistoryModule {}

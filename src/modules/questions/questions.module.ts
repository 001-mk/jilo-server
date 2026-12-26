import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource, TypeOrmModule } from '@nestjs/typeorm';
import { IsIn, IsOptional, IsString, Length } from 'class-validator';
import { DataSource, IsNull, type FindOptionsWhere } from 'typeorm';
import { ProductQuestion } from './product-question.entity.js';
import { CurrentUser, CurrentVendor, Public, Roles, Can } from '../../common/decorators.js';
import { ProductStatus, Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { trim } from '../auth/dto/auth.dto.js';
import { Product } from '../catalog/entities/product.entity.js';
import { EdgeCache } from '../infra/cache-control.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

class AskDto {
  @ApiProperty() @trim() @IsString() @Length(5, 500) question: string;
}
class AnswerDto {
  @ApiProperty() @trim() @IsString() @Length(2, 1000) answer: string;
}
class ModerateQuestionDto {
  @ApiProperty({ enum: ['published', 'hidden'] }) @IsIn(['published', 'hidden']) status: 'published' | 'hidden';
}
class QuestionQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['unanswered', 'answered'] }) @IsOptional() @IsIn(['unanswered', 'answered']) state?:
    'unanswered' | 'answered';
  @ApiPropertyOptional({ enum: ['published', 'hidden'] }) @IsOptional() @IsIn(['published', 'hidden']) status?:
    'published' | 'hidden';
}

@Injectable()
export class QuestionsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
  ) {}

  private get repo() {
    return this.dataSource.getRepository(ProductQuestion);
  }

  async publicList(productId: string, query: PaginationQueryDto) {
    const qb = this.repo
      .createQueryBuilder('q')
      .select(['q.id', 'q.userName', 'q.question', 'q.answer', 'q.answeredAt', 'q.createdAt'])
      .where('q.productId = :productId AND q.status = :published AND q.answer IS NOT NULL', {
        productId,
        published: 'published',
      })
      .orderBy('q.answeredAt', 'DESC')
      .skip(query.skip)
      .take(query.limit);
    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query);
  }

  async ask(user: AuthUser, productId: string, question: string) {
    const product = await this.dataSource
      .getRepository(Product)
      .findOneBy({ id: productId, status: ProductStatus.ACTIVE });
    if (!product) throw new NotFoundException('Product not found');
    const open = await this.repo.countBy({ userId: user.id, productId, answeredAt: IsNull() });
    if (open >= 5) throw new BadRequestException('You have several questions waiting on this product already');
    const [row] = (await this.dataSource.query('SELECT "firstName" FROM users WHERE id = $1', [user.id])) as {
      firstName: string;
    }[];
    const saved = await this.repo.save(
      this.repo.create({
        productId,
        vendorId: product.vendorId,
        userId: user.id,
        userName: row?.firstName || 'Customer',
        question,
      }),
    );
    void this.notifications.toVendor(product.vendorId, {
      type: 'question.asked',
      title: `New question on ${product.name}`,
      body: question,
      link: `/questions?id=${saved.id}`,
    });
    return { id: saved.id, question: saved.question, createdAt: saved.createdAt, answer: null };
  }

  /** The asker's own questions on a product, answered or not. */
  mine(userId: string, productId: string) {
    return this.repo.find({ where: { userId, productId }, order: { createdAt: 'DESC' }, take: 20 });
  }

  async list(query: QuestionQueryDto, vendorId?: string) {
    const where: FindOptionsWhere<ProductQuestion> = {};
    if (vendorId) where.vendorId = vendorId;
    if (query.status) where.status = query.status;
    const qb = this.repo
      .createQueryBuilder('q')
      .where(where)
      .leftJoin(Product, 'p', 'p.id = q.productId')
      .addSelect(['p.name', 'p.slug']);
    if (query.state === 'unanswered') qb.andWhere('q.answer IS NULL');
    if (query.state === 'answered') qb.andWhere('q.answer IS NOT NULL');
    if (query.search)
      qb.andWhere('(q.question ILIKE :t OR p.name ILIKE :t)', { t: `%${query.search.replace(/[%_\\]/g, '\\$&')}%` });
    const total = await qb.getCount();
    const rows = await qb.orderBy('q.createdAt', 'DESC').offset(query.skip).limit(query.limit).getRawAndEntities();
    const items = rows.entities.map((q, i) => ({
      ...q,
      userId: undefined,
      product: { name: rows.raw[i]?.p_name as string, slug: rows.raw[i]?.p_slug as string },
    }));
    return paginate(items, total, query);
  }

  async answer(vendorId: string, id: string, answer: string) {
    const q = await this.repo.findOneBy({ id, vendorId });
    if (!q) throw new NotFoundException('Question not found');
    const first = !q.answer;
    await this.repo.update(q.id, { answer, answeredAt: new Date() });
    if (first) {
      const [p] = (await this.dataSource.query('SELECT name, slug FROM products WHERE id = $1', [q.productId])) as {
        name: string;
        slug: string;
      }[];
      void this.notifications.toUser(q.userId, {
        type: 'question.answered',
        title: `The seller answered your question about ${p?.name ?? 'a product'}`,
        body: answer,
        link: p ? `/products?product_id=${encodeURIComponent(p.slug)}#questions` : null,
      });
    }
    return this.repo.findOneByOrFail({ id });
  }

  async moderate(id: string, status: 'published' | 'hidden') {
    const { affected } = await this.repo.update(id, { status });
    if (!affected) throw new NotFoundException('Question not found');
    return this.repo.findOneByOrFail({ id });
  }

  async unansweredCount(vendorId: string) {
    return {
      count: await this.repo
        .createQueryBuilder('q')
        .where('q.vendorId = :vendorId AND q.answer IS NULL', { vendorId })
        .getCount(),
    };
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('questions')
@Controller()
export class QuestionsController {
  constructor(private readonly questions: QuestionsService) {}

  @Public()
  @EdgeCache(60)
  @Get('products/:productId/questions')
  list(@Param('productId', uuid) productId: string, @Query() query: PaginationQueryDto) {
    return this.questions.publicList(productId, query);
  }

  @Get('products/:productId/questions/mine')
  mine(@CurrentUser() user: AuthUser, @Param('productId', uuid) productId: string) {
    return this.questions.mine(user.id, productId);
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Post('products/:productId/questions')
  ask(@CurrentUser() user: AuthUser, @Param('productId', uuid) productId: string, @Body() dto: AskDto) {
    return this.questions.ask(user, productId, dto.question);
  }
}

@ApiTags('vendor / questions')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/questions')
export class VendorQuestionsController {
  constructor(private readonly questions: QuestionsService) {}

  @Can('store.questions')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() query: QuestionQueryDto) {
    return this.questions.list(query, vendor.id);
  }

  @Can('store.questions')
  @Get('unanswered-count')
  count(@CurrentVendor() vendor: VendorContext) {
    return this.questions.unansweredCount(vendor.id);
  }

  @Can('store.questions')
  @Patch(':id/answer')
  answer(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Body() dto: AnswerDto) {
    return this.questions.answer(vendor.id, id, dto.answer);
  }
}

@ApiTags('admin / questions')
@Roles(...STAFF_ROLES)
@Controller('admin/questions')
export class AdminQuestionsController {
  constructor(private readonly questions: QuestionsService) {}

  @Can('content.moderate')
  @Get()
  list(@Query() query: QuestionQueryDto) {
    return this.questions.list(query);
  }

  @Can('content.moderate')
  @Patch(':id')
  moderate(@Param('id', uuid) id: string, @Body() dto: ModerateQuestionDto) {
    return this.questions.moderate(id, dto.status);
  }
}

@Module({
  imports: [TypeOrmModule.forFeature([ProductQuestion])],
  controllers: [QuestionsController, VendorQuestionsController, AdminQuestionsController],
  providers: [QuestionsService, ApprovedVendorGuard],
})
export class QuestionsModule {}

import { ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { ModerationStatus, VendorOrderStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate, type PaginationQueryDto } from '../../common/utils/pagination.js';
import { likeTerm } from '../../common/utils/text.util.js';
import { ProductsService } from '../catalog/products.service.js';
import { OrderItem } from '../orders/entities/order-item.entity.js';
import { StorageService } from '../uploads/storage.service.js';
import { User } from '../users/entities/user.entity.js';
import type { CreateReviewDto, UpdateReviewDto, VendorReviewQueryDto } from './review.dto.js';
import { Review } from './review.entity.js';

@Injectable()
export class ReviewsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly products: ProductsService,
    private readonly storage: StorageService,
  ) {}

  private get reviews() {
    return this.dataSource.getRepository(Review);
  }

  async listForProduct(productId: string, query: PaginationQueryDto) {
    const [items, total] = await this.reviews.findAndCount({
      where: { productId, status: ModerationStatus.PUBLISHED },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items, total, query);
  }

  listMine(userId: string) {
    return this.reviews
      .createQueryBuilder('r')
      .leftJoin('r.product', 'product')
      .addSelect(['product.id', 'product.name', 'product.slug'])
      .where('r.userId = :userId', { userId })
      .orderBy('r.createdAt', 'DESC')
      .take(200)
      .getMany();
  }

  async create(actor: AuthUser, productId: string, dto: CreateReviewDto) {
    const product = (await this.products.findSellableProducts([productId])).get(productId);
    if (!product) throw new NotFoundException('Product not found');
    this.storage.assertOwnUrls(dto.images ?? []);

    if (!(await this.hasPurchased(actor.id, productId))) {
      throw new ForbiddenException('You can review products after they have been delivered to you');
    }
    const user = await this.dataSource.getRepository(User).findOneByOrFail({ id: actor.id });

    try {
      const id = await this.dataSource.transaction(async (manager) => {
        const result = await manager.insert(Review, {
          productId,
          vendorId: product.vendorId,
          userId: actor.id,
          userName: `${user.firstName} ${user.lastName?.[0] ? `${user.lastName[0]}.` : ''}`.trim(),
          rating: dto.rating,
          title: dto.title ?? '',
          comment: dto.comment,
          images: dto.images ?? [],
          isVerifiedPurchase: true,
        });
        await this.products.setRating(manager, productId);
        return result.identifiers[0]!.id as string;
      });
      return this.reviews.findOneByOrFail({ id });
    } catch (err) {
      if (err instanceof QueryFailedError && (err.driverError as { code?: string }).code === '23505') {
        throw new ConflictException('You have already reviewed this product');
      }
      throw err;
    }
  }

  async update(userId: string, id: string, dto: UpdateReviewDto) {
    this.storage.assertOwnUrls(dto.images ?? []);
    const review = await this.ownReview(userId, id);
    await this.dataSource.transaction(async (manager) => {
      await manager.update(Review, { id, userId }, dto);
      await this.products.setRating(manager, review.productId);
    });
    return this.reviews.findOneByOrFail({ id });
  }

  async remove(userId: string, id: string) {
    const review = await this.ownReview(userId, id);
    await this.dataSource.transaction(async (manager) => {
      await manager.delete(Review, { id, userId });
      await this.products.setRating(manager, review.productId);
    });
  }

  // ---- vendor ----

  async vendorList(vendorId: string, query: VendorReviewQueryDto) {
    const qb = this.reviews
      .createQueryBuilder('r')
      .leftJoin('r.product', 'product')
      .addSelect(['product.id', 'product.name', 'product.slug'])
      .where('r.vendorId = :vendorId', { vendorId });
    if (query.rating) qb.andWhere('r.rating = :rating', { rating: query.rating });
    if (query.replied === 'yes') qb.andWhere('r.vendorReply IS NOT NULL');
    if (query.replied === 'no') qb.andWhere('r.vendorReply IS NULL');
    if (query.search)
      qb.andWhere('(product.name ILIKE :term OR r.comment ILIKE :term OR r.title ILIKE :term)', {
        term: likeTerm(query.search),
      });
    const [[items, total], [summary]] = await Promise.all([
      qb.orderBy('r.createdAt', 'DESC').skip(query.skip).take(query.limit).getManyAndCount(),
      // Over all the store's published reviews (what shoppers see), whatever the filters.
      this.dataSource.query(
        `SELECT COUNT(*)::int AS total, COALESCE(ROUND(AVG(rating)::numeric, 2), 0)::float AS average,
                COUNT(*) FILTER (WHERE "vendorReply" IS NULL)::int AS unreplied,
                COUNT(*) FILTER (WHERE "vendorReply" IS NULL AND rating <= 2)::int AS "unrepliedLow",
                json_build_object('1', COUNT(*) FILTER (WHERE rating = 1), '2', COUNT(*) FILTER (WHERE rating = 2), '3', COUNT(*) FILTER (WHERE rating = 3),
                                  '4', COUNT(*) FILTER (WHERE rating = 4), '5', COUNT(*) FILTER (WHERE rating = 5)) AS stars
           FROM reviews WHERE "vendorId" = $1 AND status = $2`,
        [vendorId, ModerationStatus.PUBLISHED],
      ) as Promise<Record<string, unknown>[]>,
    ]);
    return { ...paginate(items, total, query), summary };
  }

  async vendorReply(vendorId: string, id: string, comment: string) {
    const { affected } = await this.reviews.update(
      { id, vendorId },
      // An empty reply removes it.
      comment ? { vendorReply: comment, vendorRepliedAt: new Date() } : { vendorReply: null, vendorRepliedAt: null },
    );
    if (!affected) throw new NotFoundException('Review not found');
    return this.reviews.findOneByOrFail({ id });
  }

  // ---- admin ----

  async adminList(query: PaginationQueryDto & { status?: ModerationStatus }) {
    const qb = this.reviews
      .createQueryBuilder('r')
      .leftJoin('r.product', 'product')
      .addSelect(['product.id', 'product.name', 'product.slug'])
      .orderBy('r.createdAt', 'DESC');
    if (query.status) qb.andWhere('r.status = :status', { status: query.status });
    if (query.search) {
      const fields = ['r.comment', 'r.title', 'r.userName', 'product.name'];
      qb.andWhere(`(${fields.map((f) => `${f} ILIKE :term`).join(' OR ')})`, { term: likeTerm(query.search) });
    }
    const [items, total] = await qb.skip(query.skip).take(query.limit).getManyAndCount();
    return paginate(items, total, query);
  }

  async moderate(id: string, status: ModerationStatus) {
    const review = await this.reviews.findOneBy({ id });
    if (!review) throw new NotFoundException('Review not found');
    await this.dataSource.transaction(async (manager) => {
      await manager.update(Review, id, { status });
      await this.products.setRating(manager, review.productId);
    });
    return this.reviews.findOneByOrFail({ id });
  }

  private async ownReview(userId: string, id: string): Promise<Review> {
    const review = await this.reviews.findOneBy({ id, userId });
    if (!review) throw new NotFoundException('Review not found');
    return review;
  }

  private hasPurchased(userId: string, productId: string): Promise<boolean> {
    return this.dataSource
      .getRepository(OrderItem)
      .createQueryBuilder('item')
      .innerJoin('item.vendorOrder', 'vo')
      .innerJoin('vo.order', 'o')
      .where('item.productId = :productId', { productId })
      .andWhere('o.userId = :userId', { userId })
      .andWhere('vo.status = :delivered', { delivered: VendorOrderStatus.DELIVERED })
      .getExists();
  }
}

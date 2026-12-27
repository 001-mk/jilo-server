import { checkDepartment, checkServiceVariants, isService, filterDepartment, GOODS_ONLY } from './departments.js';
import { CatalogRequestsService, CatalogRulesService } from './master-catalog.js';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, EntityManager, In, QueryFailedError, type SelectQueryBuilder } from 'typeorm';
import { isUUID } from 'class-validator';
import type { AppConfig } from '../../config/configuration.js';
import { ProductStatus, VendorStatus } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate } from '../../common/utils/pagination.js';
import { likeTerm, uniqueSlug } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { StorageService } from '../uploads/storage.service.js';
import { CategoriesService } from './categories.service.js';
import { CommissionService } from './commission.service.js';
import { customerPrice, type CommissionSnapshot } from '../../common/commission.js';
import type {
  BulkPriceStockDto,
  CreateProductDto,
  ManageProductQueryDto,
  ProductFlagsDto,
  ProductQueryDto,
  ProductVariantDto,
  UpdateProductDto,
  UpdateStockDto,
} from './dto/catalog.dto.js';
import { ProductVariant } from './entities/product-variant.entity.js';
import { Product } from './entities/product.entity.js';

export interface StockLine {
  variantId: string;
  productId: string;
  quantity: number;
}

/** A variant that may be sold right now, with what checkout and the cart need about its product. */
export interface SellableVariant {
  variant: ProductVariant;
  product: Product;
  vendor: { id: string; storeName: string; slug: string };
}

/** Edits to these fields send a live product back to moderation when review is required. */
const REVIEWED_FIELDS = [
  'name',
  'description',
  'shortDescription',
  'images',
  'categoryId',
  'brand',
  'brandId',
  'brandMode',
  'specs',
  'tags',
] as const;

const SORTS: Record<string, [string, 'ASC' | 'DESC'][]> = {
  newest: [['p.createdAt', 'DESC']],
  price_asc: [
    ['p.minPrice', 'ASC'],
    ['p.id', 'ASC'],
  ],
  price_desc: [
    ['p.minPrice', 'DESC'],
    ['p.id', 'ASC'],
  ],
  popular: [
    ['p.soldCount', 'DESC'],
    ['p.id', 'ASC'],
  ],
  rating: [
    ['p.ratingAvg', 'DESC'],
    ['p.ratingCount', 'DESC'],
  ],
};

/** Why stock changes: read by the stock_movements trigger (see the Operations migration). */
export interface StockTag {
  reason: string;
  ref?: string | null;
  actorId?: string | null;
}
/** Tags every stock change in the current transaction; outside one it lasts a single statement. */
export async function tagStockChanges(manager: EntityManager, tag: StockTag): Promise<void> {
  await manager.query(
    `SELECT set_config('app.stock_reason', $1, true), set_config('app.stock_ref', $2, true), set_config('app.actor_id', $3, true)`,
    [tag.reason, tag.ref ?? '', tag.actorId ?? ''],
  );
}

/** A live variant at or below this many units counts as low stock. */
export const LOW_STOCK = 5;

const HAS_STOCK = `EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv.stock > 0)`;
/** Has at least one active variant priced below its compare-at (MRP) price. */
const ON_SALE = `EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv."compareAtPrice" > pv.price)`;
/** Biggest fractional discount among active variants (0 when none), used by the "discount" sort. */
const DISCOUNT_RATIO = `COALESCE((SELECT MAX((pv."compareAtPrice" - pv.price)::float / pv."compareAtPrice") FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv."compareAtPrice" > pv.price), 0)`;
/** Products per recommendation shelf on the product page. */
const SHELF_SIZE = 8;
const RUNNING_LOW = `EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv.stock <= ${LOW_STOCK})`;

const MANAGE_SORTS: Record<NonNullable<ManageProductQueryDto['sort']>, [string, 'ASC' | 'DESC']> = {
  updated: ['p.updatedAt', 'DESC'],
  waiting: ['p.updatedAt', 'ASC'],
  newest: ['p.createdAt', 'DESC'],
  name: ['p.name', 'ASC'],
  price_asc: ['p.minPrice', 'ASC'],
  price_desc: ['p.minPrice', 'DESC'],
  best_selling: ['p.soldCount', 'DESC'],
  rating: ['p.ratingAvg', 'DESC'],
};

/**
 * Turns free text into a safe prefix tsquery ("mang pick" → "mang:* & pick:*").
 * Only letters and digits survive, so user input can never break tsquery syntax.
 */
export function toPrefixTsQuery(search: string): string | null {
  const terms = search
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu)
    ?.slice(0, 8);
  return terms?.length ? terms.map((t) => `${t}:*`).join(' & ') : null;
}

@Injectable()
export class ProductsService {
  private readonly requiresApproval: boolean;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly categories: CategoriesService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
    private readonly commission: CommissionService,
    private readonly catalogRules: CatalogRulesService,
    private readonly catalogRequests: CatalogRequestsService,
  ) {
    this.requiresApproval = config.get('commerce', { infer: true }).productRequiresApproval;
  }

  private get products() {
    return this.dataSource.getRepository(Product);
  }

  private get variants() {
    return this.dataSource.getRepository(ProductVariant);
  }

  /** Active product of an approved vendor, with the vendor's public fields. */
  private storefront(): SelectQueryBuilder<Product> {
    return this.products
      .createQueryBuilder('p')
      .innerJoin('p.vendor', 'v', 'v.status = :approved', { approved: VendorStatus.APPROVED })
      .addSelect(['v.id', 'v.storeName', 'v.slug', 'v.holidayUntil', 'v.holidayMessage'])
      .where('p.status = :active', { active: ProductStatus.ACTIVE });
  }

  // ---------------- public storefront ----------------

  async publicList(query: ProductQueryDto) {
    const qb = this.storefront();
    const scoped = query.categoryId || query.ids?.length || query.vendorId || query.search;
    filterDepartment(qb, query.department ?? (scoped ? undefined : 'products'));
    if (query.categoryId)
      qb.andWhere('p.categoryId IN (:...cats)', { cats: await this.categories.withChildren(query.categoryId) });
    if (query.vendorId) qb.andWhere('p.vendorId = :vendorId', { vendorId: query.vendorId });
    if (query.featured) qb.andWhere('p.isFeatured = true');
    if (query.newArrival) qb.andWhere('p.isNewArrival = true');
    if (query.popular) qb.andWhere('p.isPopular = true');
    if (query.bestDeal) qb.andWhere('p.isBestDeal = true');
    if (query.onSale) qb.andWhere(ON_SALE);
    if (query.newWithinDays)
      qb.andWhere('p.createdAt >= now() - make_interval(days => :newDays)', { newDays: query.newWithinDays });
    if (query.brand) qb.andWhere('LOWER(p.brand) = LOWER(:brand)', { brand: query.brand });
    if (query.ids?.length) qb.andWhere('p.id IN (:...ids)', { ids: query.ids });
    if (query.minPrice !== undefined) qb.andWhere('p.minPrice >= :minPrice', { minPrice: query.minPrice });
    if (query.maxPrice !== undefined) qb.andWhere('p.minPrice <= :maxPrice', { maxPrice: query.maxPrice });
    if (query.inStock) {
      qb.andWhere(
        'EXISTS (SELECT 1 FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive" AND pv.stock > 0)',
      );
    }

    const tsQuery = query.search ? toPrefixTsQuery(query.search) : null;
    if (query.search && !tsQuery) return paginate([], 0, query);
    if (tsQuery) qb.andWhere(`p.searchVector @@ to_tsquery('english', :tsQuery)`, { tsQuery });

    const total = await qb.getCount();
    if (tsQuery && (!query.sort || query.sort === 'relevance')) {
      qb.orderBy(`ts_rank(p.searchVector, to_tsquery('english', :tsQuery))`, 'DESC').addOrderBy('p.id', 'ASC');
    } else if (query.sort === 'discount') {
      qb.addSelect(DISCOUNT_RATIO, 'discount_ratio').orderBy('discount_ratio', 'DESC').addOrderBy('p.id', 'ASC');
    } else {
      const sort = SORTS[query.sort ?? 'newest'] ?? SORTS.newest!;
      sort.forEach(([field, dir], i) => (i === 0 ? qb.orderBy(field, dir) : qb.addOrderBy(field, dir)));
    }
    const items = await qb.offset(query.skip).limit(query.limit).getMany();
    await this.attachActiveVariants(items);
    return paginate(items.map(toPublicProduct), total, query);
  }

  async publicGet(idOrSlug: string) {
    const qb = this.storefront();
    if (isUUID(idOrSlug)) qb.andWhere('p.id = :id', { id: idOrSlug });
    else qb.andWhere('p.slug = :slug', { slug: idOrSlug.toLowerCase() });
    const product = await qb.getOne();
    if (!product) throw new NotFoundException('Product not found');
    await this.attachActiveVariants([product]);
    return toPublicProduct(product);
  }

  /**
   * Shelves for the product page, in one request: the seller's linked products, the same brand
   * (any store), more from this seller, and similar items in the category. A product appears on
   * at most one shelf, earlier shelves winning.
   */
  async recommendations(idOrSlug: string) {
    const base = this.storefront();
    if (isUUID(idOrSlug)) base.andWhere('p.id = :id', { id: idOrSlug });
    else base.andWhere('p.slug = :slug', { slug: idOrSlug.toLowerCase() });
    const product = await base.getOne();
    if (!product) throw new NotFoundException('Product not found');

    const seen = new Set([product.id]);
    const shelf = async (
      build: (qb: SelectQueryBuilder<Product>) => void,
      sort: [string, 'ASC' | 'DESC'] = ['p.soldCount', 'DESC'],
    ) => {
      const qb = this.storefront().andWhere('p.id NOT IN (:...seen)', { seen: [...seen] });
      build(qb);
      const items = await qb.orderBy(sort[0], sort[1]).addOrderBy('p.id', 'ASC').limit(SHELF_SIZE).getMany();
      items.forEach((p) => seen.add(p.id));
      return items;
    };

    let linked: Product[] = [];
    if (product.linkedProductIds?.length) {
      const found = await this.findSellableProducts(product.linkedProductIds);
      linked = product.linkedProductIds
        .map((id) => found.get(id))
        .filter((p): p is Product => Boolean(p) && !seen.has(p!.id));
      linked.forEach((p) => seen.add(p.id));
    }
    const sameBrand = product.brand
      ? await shelf((qb) => qb.andWhere('LOWER(p.brand) = LOWER(:brand)', { brand: product.brand }))
      : [];
    const fromSeller = await shelf((qb) => qb.andWhere('p.vendorId = :vendorId', { vendorId: product.vendorId }));
    const category = product.categoryId ? await this.categories.withChildren(product.categoryId) : [];
    const similar = await shelf(
      (qb) => qb.andWhere('p.categoryId IN (:...cats)', { cats: category }),
      ['p.ratingAvg', 'DESC'],
    );

    const all = [...linked, ...sameBrand, ...fromSeller, ...similar];
    await this.attachActiveVariants(all);
    return {
      brand: product.brand,
      vendor: product.vendor,
      linked: linked.map(toPublicProduct),
      sameBrand: sameBrand.map(toPublicProduct),
      fromSeller: fromSeller.map(toPublicProduct),
      similar: similar.map(toPublicProduct),
    };
  }

  /** Brands with live products, most products first (for brand filters and brand pages). */
  async brands() {
    const rows = (await this.storefront()
      .select('MIN(p.brand)', 'name')
      .addSelect('COUNT(*)::int', 'productCount')
      .andWhere("p.brand IS NOT NULL AND p.brand <> ''")
      .groupBy('LOWER(p.brand)')
      .orderBy('"productCount"', 'DESC')
      .addOrderBy('name', 'ASC')
      .limit(300)
      .getRawMany()) as { name: string; productCount: number }[];
    return rows.map((r) => ({ name: r.name, productCount: Number(r.productCount) }));
  }

  // ---------------- vendor ----------------

  async vendorList(vendor: VendorContext, query: ManageProductQueryDto) {
    const qb = this.products
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.variants', 'variant')
      .leftJoin('p.category', 'category')
      .addSelect(['category.id', 'category.name'])
      .where('p.vendorId = :vendorId', { vendorId: vendor.id });
    await this.applyManageFilters(qb, { ...query, vendorId: undefined } as ManageProductQueryDto);
    const [items, total] = await qb.skip(query.skip).take(query.limit).getManyAndCount();
    return paginate(items, total, query);
  }

  /** Catalog health for the products page: counts by status, stock problems and storefront flags. */
  async stats(vendorId?: string) {
    const [row] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'draft')::int AS draft,
              COUNT(*) FILTER (WHERE status = 'pending_review')::int AS pending_review,
              COUNT(*) FILTER (WHERE status = 'active')::int AS active,
              COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected,
              COUNT(*) FILTER (WHERE status = 'archived')::int AS archived,
              MIN("updatedAt") FILTER (WHERE status = 'pending_review') AS "oldestPendingAt",
              COUNT(*) FILTER (WHERE status = 'active' AND ${GOODS_ONLY} AND NOT ${HAS_STOCK})::int AS "outOfStock",
              COUNT(*) FILTER (WHERE status = 'active' AND ${GOODS_ONLY} AND ${HAS_STOCK} AND ${RUNNING_LOW})::int AS "lowStock",
              COUNT(*) FILTER (WHERE status = 'active' AND "isFeatured")::int AS featured,
              COUNT(*) FILTER (WHERE status = 'active' AND "isNewArrival")::int AS "newArrival",
              COUNT(*) FILTER (WHERE status = 'active' AND "isPopular")::int AS popular,
              COUNT(*) FILTER (WHERE status = 'active' AND "isBestDeal")::int AS "bestDeal",
              COUNT(*) FILTER (WHERE status = 'active' AND ${GOODS_ONLY} AND "soldCount" = 0)::int AS "neverSold",
              COUNT(DISTINCT "vendorId") FILTER (WHERE status = 'active')::int AS "liveStores",
              COALESCE(SUM("soldCount"), 0)::int AS "unitsSold"
         FROM products p WHERE ($1::uuid IS NULL OR p."vendorId" = $1)`,
      [vendorId ?? null],
    )) as Record<string, number | string | null>[];
    const n = (key: string) => Number(row?.[key] ?? 0);
    const oldest = row?.oldestPendingAt;
    return {
      byStatus: {
        total: n('total'),
        draft: n('draft'),
        pending_review: n('pending_review'),
        active: n('active'),
        rejected: n('rejected'),
        archived: n('archived'),
      },
      oldestPendingAt: oldest ? new Date(oldest).toISOString() : null,
      outOfStock: n('outOfStock'),
      lowStock: n('lowStock'),
      lowStockThreshold: LOW_STOCK,
      flags: { featured: n('featured'), newArrival: n('newArrival'), popular: n('popular'), bestDeal: n('bestDeal') },
      neverSold: n('neverSold'),
      liveStores: n('liveStores'),
      unitsSold: n('unitsSold'),
    };
  }

  /** Filters and sort shared by the vendor and admin product lists. */
  private async applyManageFilters(qb: SelectQueryBuilder<Product>, query: ManageProductQueryDto): Promise<void> {
    filterDepartment(qb, query.stock ? 'products' : query.department);
    if (query.stock && query.department) filterDepartment(qb, query.department);
    if (query.status) qb.andWhere('p.status = :status', { status: query.status });
    if (query.vendorId) qb.andWhere('p.vendorId = :vendorId', { vendorId: query.vendorId });
    if (query.categoryId)
      qb.andWhere('p.categoryId IN (:...cats)', { cats: await this.categories.withChildren(query.categoryId) });
    if (query.search) qb.andWhere('(p.name ILIKE :term OR p.brand ILIKE :term)', { term: likeTerm(query.search) });
    if (query.stock === 'out') qb.andWhere(`NOT ${HAS_STOCK}`);
    if (query.stock === 'low') qb.andWhere(`${HAS_STOCK} AND ${RUNNING_LOW}`);
    if (query.flag === 'featured') qb.andWhere('p.isFeatured = true');
    if (query.flag === 'new_arrival') qb.andWhere('p.isNewArrival = true');
    if (query.flag === 'popular') qb.andWhere('p.isPopular = true');
    if (query.flag === 'best_deal') qb.andWhere('p.isBestDeal = true');
    const [field, dir] = MANAGE_SORTS[query.sort ?? 'updated'];
    qb.orderBy(field, dir).addOrderBy('p.id', 'ASC').addOrderBy('variant.position', 'ASC');
  }

  async vendorGet(vendor: VendorContext, id: string): Promise<Product> {
    const product = await this.products.findOne({
      where: { id, vendorId: vendor.id },
      relations: { variants: true },
      order: { variants: { position: 'ASC' } },
    });
    if (!product) throw new NotFoundException('Product not found');
    const catalogRequests = (await this.dataSource.query(
      `SELECT r.id, r.number, r.type, r.name, r.status, r."adminNote" FROM product_catalog_requests pcr JOIN catalog_requests r ON r.id = pcr."requestId" WHERE pcr."productId" = $1`,
      [id],
    )) as unknown[];
    return Object.assign(product, { catalogRequests });
  }

  async create(vendor: VendorContext, dto: CreateProductDto, req: Request) {
    if (dto.categoryId) await this.categories.assertActive(dto.categoryId);
    this.storage.assertOwnUrls((dto.images ?? []).map((i) => i.url));
    await this.catalogRules.assertTaxRate(dto.taxRate);
    const specs = cleanSpecs(dto.specs);
    checkDepartment(specs);
    checkServiceVariants(specs, dto.variants);
    const requestIds = dto.catalogRequestIds ?? [];
    await this.catalogRules.assertRequestsLinkable(vendor.id, requestIds);
    let brand = await this.catalogRules.resolveBrand(vendor, dto);
    if (!brand.brandId && dto.submit) brand = await this.catalogRules.generic();
    if (dto.submit) {
      await this.catalogRules.assertSubmittable(vendor.id, {
        categoryId: dto.categoryId ?? null,
        brandId: brand.brandId,
        specs,
        variants: dto.variants,
      });
    }
    if (!dto.categoryId && !requestIds.length) throw new BadRequestException('Choose a category, or request a new one');
    // The seller's prices go through the commission rule (markup adds the marketplace margin).
    const rule = await this.commission.ruleFor({ vendorId: vendor.id, categoryId: dto.categoryId ?? null });
    const variants = priced(
      normalizeVariants(dto.variants, (dto.images ?? []).map((i) => i.url)),
      rule,
    );
    const linkedProductIds = await this.linkable(vendor.id, dto.linkedProductIds);

    const product = await this.saveCatchingDuplicates(() =>
      this.products.save(
        this.products.create({
          vendorId: vendor.id,
          name: dto.name,
          slug: uniqueSlug(dto.name),
          description: dto.description,
          shortDescription: dto.shortDescription ?? '',
          categoryId: dto.categoryId ?? null,
          tags: normalizeTags(dto.tags),
          brand: brand.brand,
          brandId: brand.brandId,
          specs,
          linkedProductIds,
          images: (dto.images ?? []).map((i) => ({ url: i.url, alt: i.alt ?? '' })),
          taxRate: dto.taxRate ?? 0,
          hsnCode: dto.hsnCode ?? null,
          deliveryType: dto.deliveryType ?? 'standard',
          ...customizationFields(dto, { isCustomizable: false, customizationRequired: false, customizationHint: null }),
          status: dto.submit ? this.submittedStatus() : ProductStatus.DRAFT,
          minPrice: minActivePrice(variants),
          variants: variants.map((v) => this.variants.create({ ...v, vendorId: vendor.id })),
        }),
      ),
    );
    if (requestIds.length)
      await this.catalogRules.linkRequests(this.dataSource.manager, vendor.id, product.id, requestIds);
    this.audit.record({ action: 'product.created', entityType: 'product', entityId: product.id, req });
    return this.vendorGet(vendor, product.id);
  }

  async update(vendor: VendorContext, id: string, dto: UpdateProductDto, req: Request) {
    const product = await this.vendorGet(vendor, id);
    if (product.status === ProductStatus.ARCHIVED) throw new BadRequestException('Archived products cannot be edited');
    if (dto.categoryId) await this.categories.assertActive(dto.categoryId);
    if (dto.images) this.storage.assertOwnUrls(dto.images.map((i) => i.url));
    await this.catalogRules.assertRequestsLinkable(vendor.id, dto.catalogRequestIds ?? []);
    await this.catalogRules.assertTaxRate(dto.taxRate);

    const changes: Partial<Product> = {};
    if (dto.brandId !== undefined || dto.brandMode !== undefined || dto.brand !== undefined) {
      const b = await this.catalogRules.resolveBrand(vendor, dto);
      changes.brandId = b.brandId;
      changes.brand = b.brand;
    }
    if (dto.specs !== undefined) {
      changes.specs = cleanSpecs(dto.specs);
      checkDepartment(changes.specs, product.specs);
    }
    checkServiceVariants(changes.specs ?? product.specs, dto.variants);
    if (dto.name !== undefined) changes.name = dto.name;
    if (dto.description !== undefined) changes.description = dto.description;
    if (dto.shortDescription !== undefined) changes.shortDescription = dto.shortDescription;
    if (dto.categoryId !== undefined) changes.categoryId = dto.categoryId;
    if (dto.tags !== undefined) changes.tags = normalizeTags(dto.tags);
    if (dto.linkedProductIds !== undefined)
      changes.linkedProductIds = await this.linkable(vendor.id, dto.linkedProductIds, id);
    if (dto.images !== undefined) changes.images = dto.images.map((i) => ({ url: i.url, alt: i.alt ?? '' }));
    if (dto.taxRate !== undefined) changes.taxRate = dto.taxRate;
    if (dto.hsnCode !== undefined) changes.hsnCode = dto.hsnCode || null;
    if (dto.deliveryType !== undefined) changes.deliveryType = dto.deliveryType;
    Object.assign(changes, customizationFields(dto, product));

    const contentChanged = REVIEWED_FIELDS.some((field) => dto[field] !== undefined);
    const goingLive =
      (dto.submit && [ProductStatus.DRAFT, ProductStatus.REJECTED].includes(product.status)) ||
      (product.status === ProductStatus.ACTIVE && contentChanged);
    if (goingLive) {
      if (dto.catalogRequestIds?.length)
        throw new BadRequestException('Save as a draft while your catalog request is pending');
      if (changes.brandId === undefined && !product.brandId) Object.assign(changes, await this.catalogRules.generic());
      await this.catalogRules.assertSubmittable(vendor.id, {
        id: product.id,
        categoryId: changes.categoryId !== undefined ? changes.categoryId : product.categoryId,
        brandId: changes.brandId !== undefined ? changes.brandId : product.brandId,
        specs: changes.specs ?? product.specs,
        variants: dto.variants ?? product.variants,
      });
    }
    if (dto.submit && [ProductStatus.DRAFT, ProductStatus.REJECTED].includes(product.status)) {
      changes.status = this.submittedStatus();
      changes.rejectionReason = null;
    } else if (product.status === ProductStatus.ACTIVE && contentChanged && this.requiresApproval) {
      changes.status = ProductStatus.PENDING_REVIEW;
    }

    await this.saveCatchingDuplicates(() =>
      this.dataSource.transaction(async (manager) => {
        await tagStockChanges(manager, { reason: 'edit', ref: product.name });
        if (dto.variants) {
          const rule = await this.commission.ruleFor(
            { productId: product.id, vendorId: vendor.id, categoryId: dto.categoryId ?? product.categoryId ?? null },
            manager,
          );
          const gallery = (changes.images ?? product.images).map((i) => i.url);
          const next = priced(normalizeVariants(dto.variants, gallery), rule);
          await this.syncVariants(manager, product, next);
          changes.minPrice = minActivePrice(next);
        } else if (changes.images) {
          // A variant image must stay one of the product's images.
          await manager.query(
            `UPDATE product_variants SET "imageUrl" = NULL WHERE "productId" = $1 AND "imageUrl" IS NOT NULL AND NOT ("imageUrl" = ANY($2))`,
            [product.id, changes.images.map((i) => i.url)],
          );
        }
        if (Object.keys(changes).length) await manager.update(Product, product.id, changes);
        if (dto.catalogRequestIds?.length)
          await this.catalogRules.linkRequests(manager, vendor.id, product.id, dto.catalogRequestIds);
      }),
    );
    if (dto.categoryId && !dto.variants) await this.commission.reprice([id]);
    this.audit.record({ action: 'product.updated', entityType: 'product', entityId: id, req });
    return this.vendorGet(vendor, id);
  }

  /**
   * Spreadsheet update of prices / MRP / stock by SKU, all-or-nothing. Price changes don't need
   * re-approval (only content fields do). Unknown SKUs are reported, not fatal.
   */
  async bulkPriceStock(vendor: VendorContext, rows: BulkPriceStockDto['rows'], req: Request) {
    const bySku = new Map(rows.map((r) => [r.sku.toUpperCase(), r]));
    const result = await this.dataSource.transaction(async (manager) => {
      await tagStockChanges(manager, { reason: 'bulk', actorId: (req.user as { id?: string } | undefined)?.id });
      const variants = await manager.find(ProductVariant, {
        where: { vendorId: vendor.id, sku: In([...bySku.keys()]) },
        relations: { product: true },
      });
      if (variants.some((v) => isService(v.product.specs)))
        throw new BadRequestException('Remove services from the price and stock sheet');
      const found = new Set(variants.map((v) => v.sku));
      // Validate every row first: nothing is written unless the whole sheet is valid.
      const planned = variants.map((v) => {
        const r = bySku.get(v.sku)!;
        const price = r.price ?? v.vendorPrice;
        const compareAtPrice = r.compareAtPrice === undefined ? v.compareAtPrice : r.compareAtPrice || null;
        return { v, price, compareAtPrice, stock: r.stock };
      });
      const errors = planned
        .filter((p) => p.compareAtPrice !== null && p.compareAtPrice < p.price)
        .map((p) => ({ sku: p.v.sku, error: 'MRP is below the selling price' }));
      if (errors.length) return { updated: 0, notFound: [], errors, touched: [] as string[] };
      const touched = new Set<string>();
      for (const p of planned) {
        // The sheet holds the seller's price; the customer price is re-computed from the rule just after.
        await manager.update(ProductVariant, p.v.id, {
          vendorPrice: p.price,
          compareAtPrice: p.compareAtPrice,
          ...(p.stock !== undefined ? { stock: p.stock } : {}),
        });
        touched.add(p.v.productId);
      }
      if (touched.size) {
        await manager.query(
          `UPDATE products p SET "minPrice" = COALESCE((SELECT MIN(price) FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive"), 0)
            WHERE p.id = ANY($1)`,
          [[...touched]],
        );
      }
      return {
        updated: variants.length,
        notFound: [...bySku.keys()].filter((s) => !found.has(s)),
        errors,
        touched: [...touched],
      };
    });
    // New seller prices → customer prices under each product's commission rule.
    if (result.touched.length) await this.commission.reprice(result.touched);
    if (result.updated)
      this.audit.record({
        action: 'product.bulk_price_stock',
        entityType: 'vendor',
        entityId: vendor.id,
        metadata: { rows: result.updated },
        req,
      });
    const { touched: _t, ...response } = result;
    return response;
  }

  /** Spreadsheet import: each product is created as its own draft; one bad row doesn't stop the rest. */
  async bulkCreate(vendor: VendorContext, products: CreateProductDto[], req: Request) {
    const results: { index: number; id?: string; name: string; error?: string }[] = [];
    for (const [index, dto] of products.entries()) {
      try {
        // A brand name not in the master list becomes a brand request the draft waits for.
        let catalogRequestIds = dto.catalogRequestIds;
        if (
          dto.brand &&
          !dto.brandId &&
          !dto.brandMode &&
          !(await this.catalogRules.resolveBrand(vendor, { brand: dto.brand })).brandId
        ) {
          const r = await this.catalogRequests.create(vendor, req.user as AuthUser, {
            type: 'brand',
            name: dto.brand,
            description: `Brand of products uploaded in bulk by ${vendor.storeName}.`,
            sampleProduct: dto.name.slice(0, 200),
            reason: 'Requested automatically from a bulk product upload.',
          });
          catalogRequestIds = [...(catalogRequestIds ?? []), r.id];
        }
        const created = await this.create(vendor, { ...dto, catalogRequestIds, submit: false }, req);
        results.push({ index, id: created.id, name: dto.name });
      } catch (err) {
        results.push({ index, name: dto.name, error: (err as Error).message });
      }
    }
    return { created: results.filter((r) => r.id).length, failed: results.filter((r) => r.error).length, results };
  }

  async archive(vendor: VendorContext, id: string, req: Request): Promise<void> {
    const { affected } = await this.products.update({ id, vendorId: vendor.id }, { status: ProductStatus.ARCHIVED });
    if (!affected) throw new NotFoundException('Product not found');
    this.audit.record({ action: 'product.archived', entityType: 'product', entityId: id, req });
  }

  async updateStock(vendor: VendorContext, id: string, dto: UpdateStockDto) {
    const product = await this.vendorGet(vendor, id);
    if (isService(product.specs)) throw new BadRequestException('Services do not carry stock');
    await this.dataSource.transaction(async (manager) => {
      await tagStockChanges(manager, { reason: 'adjust' });
      for (const item of dto.items) {
        const sku = item.sku.toUpperCase();
        const { affected } = await manager.update(
          ProductVariant,
          { productId: product.id, sku },
          { stock: item.stock },
        );
        if (!affected) throw new BadRequestException(`Unknown SKU ${sku}`);
      }
    });
    return this.vendorGet(vendor, id);
  }

  /** Low-stock list for the vendor dashboard. */
  lowStock(vendorId: string, threshold = LOW_STOCK) {
    return this.variants
      .createQueryBuilder('variant')
      .innerJoin('variant.product', 'p')
      .select(['variant.id', 'variant.sku', 'variant.title', 'variant.stock', 'p.id', 'p.name', 'p.slug'])
      .where('variant.vendorId = :vendorId', { vendorId })
      .andWhere(GOODS_ONLY)
      .andWhere('variant.isActive = true AND variant.stock <= :threshold', { threshold })
      .andWhere('p.status = :active', { active: ProductStatus.ACTIVE })
      .orderBy('variant.stock', 'ASC')
      .limit(20)
      .getRawMany();
  }

  // ---------------- admin ----------------

  async adminList(query: ManageProductQueryDto) {
    const qb = this.products
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.variants', 'variant')
      .leftJoin('p.vendor', 'vendor')
      .addSelect(['vendor.id', 'vendor.storeName', 'vendor.slug'])
      .leftJoin('p.category', 'category')
      .addSelect(['category.id', 'category.name']);
    await this.applyManageFilters(qb, query);
    const [items, total] = await qb.skip(query.skip).take(query.limit).getManyAndCount();
    return paginate(items, total, query);
  }

  async adminGet(id: string) {
    const product = await this.products.findOne({
      where: { id },
      relations: { variants: true, vendor: true, category: true },
      order: { variants: { position: 'ASC' } },
    });
    if (!product) throw new NotFoundException('Product not found');
    return product;
  }

  async approve(id: string, req: Request) {
    const { affected } = await this.products.update(
      { id, status: ProductStatus.PENDING_REVIEW },
      { status: ProductStatus.ACTIVE, rejectionReason: null },
    );
    if (!affected) throw new BadRequestException('Only products pending review can be approved');
    this.audit.record({ action: 'admin.product_approved', entityType: 'product', entityId: id, req });
    return this.adminGet(id);
  }

  async reject(id: string, reason: string, req: Request) {
    const { affected } = await this.products.update(
      { id, status: In([ProductStatus.PENDING_REVIEW, ProductStatus.ACTIVE]) },
      { status: ProductStatus.REJECTED, rejectionReason: reason },
    );
    if (!affected) throw new BadRequestException('Only pending or active products can be rejected');
    this.audit.record({
      action: 'admin.product_rejected',
      entityType: 'product',
      entityId: id,
      metadata: { reason },
      req,
    });
    return this.adminGet(id);
  }

  async setFlags(id: string, dto: ProductFlagsDto) {
    if (Object.keys(dto).length) await this.products.update(id, dto);
    return this.adminGet(id);
  }

  // ---------------- used by other modules ----------------

  /** Variants that may be sold right now: active variant, active product, approved vendor. */
  async findSellableVariants(variantIds: string[], manager?: EntityManager): Promise<Map<string, SellableVariant>> {
    const ids = [...new Set(variantIds)].filter((id) => isUUID(id));
    if (!ids.length) return new Map();
    const rows = await (manager ?? this.dataSource.manager)
      .getRepository(ProductVariant)
      .createQueryBuilder('variant')
      .innerJoinAndSelect('variant.product', 'p', 'p.status = :active', { active: ProductStatus.ACTIVE })
      .innerJoinAndSelect('p.vendor', 'v', 'v.status = :approved', { approved: VendorStatus.APPROVED })
      .where('variant.id IN (:...ids)', { ids })
      .andWhere('variant.isActive = true')
      .andWhere(GOODS_ONLY)
      // A store on holiday keeps its listings visible but takes no orders.
      .andWhere('(v.holidayUntil IS NULL OR v.holidayUntil < now())')
      .getMany();
    return new Map(
      rows.map((variant) => [
        variant.id,
        {
          variant,
          product: variant.product,
          vendor: {
            id: variant.product.vendor.id,
            storeName: variant.product.vendor.storeName,
            slug: variant.product.vendor.slug,
          },
        },
      ]),
    );
  }

  /** Storefront products by id (for wishlist / history), with public vendor fields. */
  async findSellableProducts(ids: string[]): Promise<Map<string, Product>> {
    const valid = [...new Set(ids)].filter((id) => isUUID(id));
    if (!valid.length) return new Map();
    const items = await this.storefront().andWhere('p.id IN (:...ids)', { ids: valid }).getMany();
    return new Map(items.map((p) => [p.id, p]));
  }

  /**
   * Decrements stock for every line inside the caller's transaction. Each UPDATE only
   * matches while enough stock remains, so concurrent checkouts can never oversell; if any
   * line fails the whole transaction (and the order) rolls back.
   */
  async reserveStock(manager: EntityManager, lines: StockLine[], tag: StockTag = { reason: 'sale' }): Promise<void> {
    await tagStockChanges(manager, tag);
    for (const line of lines) {
      const result = await manager
        .createQueryBuilder()
        .update(ProductVariant)
        .set({ stock: () => '"stock" - :qty' })
        .where('id = :id AND "isActive" = true AND stock >= :qty', { id: line.variantId, qty: line.quantity })
        .execute();
      if (!result.affected) throw new OutOfStockError(line);
      // A live flash sale with a quantity limit: count these units, or fail the whole checkout when the
      // sale quantity is used up (the price goes back to normal within a minute).
      if (tag.reason === 'sale') {
        const [flash] = (await manager.query(
          `WITH live AS (SELECT id, "quantityLimit", "soldCount" FROM flash_sale_items WHERE "variantId" = $1 AND state = 'live' FOR UPDATE),
                upd AS (UPDATE flash_sale_items f SET "soldCount" = f."soldCount" + $2 FROM live
                        WHERE f.id = live.id AND (live."quantityLimit" IS NULL OR live."soldCount" + $2 <= live."quantityLimit") RETURNING f.id)
           SELECT (SELECT COUNT(*) FROM live)::int AS live, (SELECT COUNT(*) FROM upd)::int AS counted`,
          [line.variantId, line.quantity],
        )) as { live: number; counted: number }[];
        if (flash && flash.live > 0 && flash.counted === 0) throw new FlashSaleSoldOutError(line);
      }
      await manager.increment(Product, { id: line.productId }, 'soldCount', line.quantity);
    }
  }

  async releaseStock(manager: EntityManager, lines: StockLine[], tag: StockTag = { reason: 'restock' }): Promise<void> {
    await tagStockChanges(manager, tag);
    for (const line of lines) {
      await manager.increment(ProductVariant, { id: line.variantId }, 'stock', line.quantity);
      await manager.decrement(Product, { id: line.productId }, 'soldCount', line.quantity);
    }
  }

  async setRating(manager: EntityManager, productId: string): Promise<void> {
    await manager.query(
      `UPDATE products p SET "ratingAvg" = COALESCE(s.avg, 0), "ratingCount" = COALESCE(s.count, 0)
       FROM (SELECT ROUND(AVG(rating)::numeric, 1) AS avg, COUNT(*)::int AS count
             FROM reviews WHERE "productId" = $1 AND status = 'published') s
       WHERE p.id = $1`,
      [productId],
    );
  }

  private submittedStatus(): ProductStatus {
    return this.requiresApproval ? ProductStatus.PENDING_REVIEW : ProductStatus.ACTIVE;
  }

  /** Upserts variants by SKU and removes the ones no longer listed. */
  private async syncVariants(manager: EntityManager, product: Product, next: NormalizedVariant[]): Promise<void> {
    const existing = new Map(product.variants.map((v) => [v.sku, v]));
    for (const v of next) {
      const current = existing.get(v.sku);
      if (current) {
        await manager.update(ProductVariant, current.id, v);
        existing.delete(v.sku);
      } else {
        await manager.insert(ProductVariant, { ...v, productId: product.id, vendorId: product.vendorId });
      }
    }
    if (existing.size) {
      await manager.delete(ProductVariant, { id: In([...existing.values()].map((v) => v.id)) });
    }
  }

  private async attachActiveVariants(products: Product[]): Promise<void> {
    if (!products.length) return;
    const variants = await this.variants.find({
      where: { productId: In(products.map((p) => p.id)), isActive: true },
      order: { position: 'ASC' },
    });
    for (const p of products) p.variants = variants.filter((v) => v.productId === p.id);
  }

  /** Linked products must be this seller's own, not archived, and not the product itself. Order is kept. */
  private async linkable(vendorId: string, ids: string[] | undefined, selfId?: string): Promise<string[]> {
    const wanted = [...new Set(ids ?? [])].filter((id) => id !== selfId);
    if (!wanted.length) return [];
    const owned = await this.products.find({ where: { id: In(wanted), vendorId }, select: { id: true, status: true } });
    const ok = new Set(owned.filter((p) => p.status !== ProductStatus.ARCHIVED).map((p) => p.id));
    const bad = wanted.filter((id) => !ok.has(id));
    if (bad.length) throw new BadRequestException('Linked products must be your own, non-archived products');
    return wanted;
  }

  private async saveCatchingDuplicates<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof QueryFailedError && (err.driverError as { code?: string }).code === '23505') {
        throw new ConflictException('One of these SKUs is already used by another of your products');
      }
      throw err;
    }
  }
}

export class OutOfStockError extends BadRequestException {
  constructor(readonly line: StockLine) {
    super('An item in your cart is out of stock or no longer available');
  }
}

/** The flash-sale quantity of a variant is used up (its regular stock may remain). */
export class FlashSaleSoldOutError extends OutOfStockError {}

type NormalizedVariant = Pick<
  ProductVariant,
  | 'sku'
  | 'title'
  | 'attributes'
  | 'price'
  | 'vendorPrice'
  | 'compareAtPrice'
  | 'stock'
  | 'isActive'
  | 'imageUrl'
  | 'position'
  | 'weightGrams'
  | 'batchNumber'
  | 'barcode'
  | 'expiresOn'
  | 'lengthCm'
  | 'breadthCm'
  | 'heightCm'
>;

/** Customer prices from the sellers' prices under one rule (never above MRP). */
const priced = (variants: NormalizedVariant[], rule: CommissionSnapshot): NormalizedVariant[] =>
  variants.map((v) => ({ ...v, price: customerPrice(v.vendorPrice, rule, v.compareAtPrice) }));

/** `gallery`: the product's image URLs; a variant image outside it is dropped. */
function normalizeVariants(variants: ProductVariantDto[], gallery: string[]): NormalizedVariant[] {
  const skus = new Set<string>();
  const images = new Set(gallery);
  return variants.map((v, position) => {
    const sku = v.sku.toUpperCase();
    if (skus.has(sku)) throw new BadRequestException(`Duplicate SKU ${sku}`);
    skus.add(sku);
    if (v.compareAtPrice !== undefined && v.compareAtPrice < v.price) {
      throw new BadRequestException(`compareAtPrice must be at least price for SKU ${sku}`);
    }
    return {
      sku,
      title: v.title,
      attributes: sanitizeAttributes(v.attributes),
      price: v.price,
      vendorPrice: v.price,
      compareAtPrice: v.compareAtPrice ?? null,
      stock: v.stock,
      isActive: v.isActive ?? true,
      imageUrl: v.imageUrl && images.has(v.imageUrl) ? v.imageUrl : null,
      position,
      weightGrams: v.weightGrams ?? null,
      batchNumber: v.batchNumber ?? null,
      barcode: v.barcode ? validGtin(v.barcode) : null,
      expiresOn: v.expiresOn ?? null,
      lengthCm: v.lengthCm ?? null,
      breadthCm: v.breadthCm ?? null,
      heightCm: v.heightCm ?? null,
    };
  });
}

function sanitizeAttributes(input: Record<string, string> | undefined): Record<string, string> {
  const entries = Object.entries(input ?? {});
  if (entries.length > 10) throw new BadRequestException('A variant can have at most 10 attributes');
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9 _-]{1,40}$/.test(key) || typeof value !== 'string' || value.length > 100) {
      throw new BadRequestException('Variant attributes must be short text key/value pairs');
    }
  }
  return Object.fromEntries(entries);
}

const minActivePrice = (variants: NormalizedVariant[]): number => {
  const prices = variants.filter((v) => v.isActive).map((v) => v.price);
  return prices.length ? Math.min(...prices) : 0;
};

const normalizeTags = (tags: string[] | undefined): string[] => [
  ...new Set((tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)),
];

type CustomizationFields = Pick<Product, 'isCustomizable' | 'customizationRequired' | 'customizationHint'>;

/** Customization settings after applying the DTO to the current ones. "Required" only makes sense on a customizable product. */
function customizationFields(dto: Partial<CreateProductDto>, current: CustomizationFields): CustomizationFields {
  const isCustomizable = dto.isCustomizable ?? current.isCustomizable;
  const hint = dto.customizationHint !== undefined ? dto.customizationHint.trim() || null : current.customizationHint;
  return {
    isCustomizable,
    customizationRequired: isCustomizable && (dto.customizationRequired ?? current.customizationRequired),
    customizationHint: isCustomizable ? hint : null,
  };
}

/** Storefront view: hides moderation details and internal ids. */
function toPublicProduct(product: Product) {
  const { rejectionReason: _r, linkedProductIds: _l, ...rest } = product;
  return {
    ...rest,
    variants: (product.variants ?? []).map(({ vendorId: _v, productId: _p, vendorPrice: _vp, ...variant }) => variant),
  };
}

/** Product-level attribute values: short strings only. */
function cleanSpecs(input: Record<string, unknown> | undefined): Record<string, string> {
  const entries = Object.entries(input ?? {});
  if (entries.length > 40) throw new BadRequestException('Too many product details');
  const out: Record<string, string> = {};
  for (const [k, v] of entries) {
    if (
      !/^[a-z][a-z0-9_]{0,39}$/.test(k) ||
      (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean')
    ) {
      throw new BadRequestException('Product details must be short key/value pairs');
    }
    const text = String(v).trim().slice(0, 200);
    if (text) out[k] = text;
  }
  return out;
}

/** GTIN check digit (GS1 mod-10): catches mistyped barcodes. */
function validGtin(code: string): string {
  const digits = code.split('').map(Number);
  const check = digits.pop()!;
  const sum = digits.reverse().reduce((s, d, i) => s + d * (i % 2 === 0 ? 3 : 1), 0);
  if ((10 - (sum % 10)) % 10 !== check) throw new BadRequestException(`Barcode ${code} is not valid (check digit)`);
  return code;
}

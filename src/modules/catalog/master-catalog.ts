import {
  BadRequestException,
  ConflictException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiProperty, ApiPropertyOptional, ApiTags, PartialType } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { DataSource, type EntityManager } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Public, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { EdgeCache } from '../infra/cache-control.js';
import { MailService } from '../mail/mail.service.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { detectImage, StorageService } from '../uploads/storage.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CommissionService } from './commission.service.js';

// ============================================================================================
// Shared helpers
// ============================================================================================

/** "Cold-Pressed  Oils!" → "coldpressedoils": how duplicates are recognised. */
export const normalizeName = (name: string) =>
  name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]/g, '');
const slugify = (name: string) =>
  `${
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 80) || 'item'
  }-${randomUUID().slice(0, 6)}`;
const OPEN = ['pending', 'under_review', 'revision_required'] as const;
export const REQUEST_TYPES = ['category', 'subcategory', 'brand', 'brand_authorization'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];
const TYPE_LABEL: Record<RequestType, string> = {
  category: 'category',
  subcategory: 'subcategory',
  brand: 'brand',
  brand_authorization: 'brand authorization',
};

/** GST slabs in use in India (incl. the 2025 rates and older slabs still found on stock). */
export const DEFAULT_TAX_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

/** A variant option may be stored under the attribute's key ("size") or its label ("Size"). */
const variantValue = (attrs: Record<string, string> | undefined, a: { key: string; label: string }) => {
  if (!attrs) return undefined;
  const hit = Object.entries(attrs).find(
    ([k]) => k === a.key || k.toLowerCase() === a.label.toLowerCase() || k.toLowerCase() === a.key,
  );
  return hit?.[1];
};

/** Levenshtein distance (small strings only). */
function distance(a: string, b: string): number {
  if (a === b) return 0;
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length]!;
}
const similar = (a: string, b: string) =>
  a === b ||
  (a.length > 3 && (a.includes(b) || b.includes(a))) ||
  distance(a, b) <= (Math.min(a.length, b.length) > 6 ? 2 : 1);

// ============================================================================================
// DTOs
// ============================================================================================

export class CatalogRequestDto {
  @ApiProperty({ enum: REQUEST_TYPES }) @IsIn(REQUEST_TYPES) type: RequestType;
  @ApiPropertyOptional({ description: 'Category / subcategory / brand name (not for brand authorization)' })
  @ValidateIf((o: CatalogRequestDto) => o.type !== 'brand_authorization')
  @trim()
  @IsString()
  @Length(2, 80)
  name?: string;
  @ApiPropertyOptional({ description: 'Subcategory: its parent category' })
  @ValidateIf((o: CatalogRequestDto) => o.type === 'subcategory')
  @IsUUID()
  parentId?: string;
  @ApiPropertyOptional({ description: 'Brand authorization: the brand' })
  @ValidateIf((o: CatalogRequestDto) => o.type === 'brand_authorization')
  @IsUUID()
  brandId?: string;
  @ApiProperty() @trim() @IsString() @Length(10, 1000) description: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) imageUrl?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https', 'http'], require_protocol: true })
  @MaxLength(300)
  website?: string;
  @ApiProperty({ description: 'A product you want to list under it' })
  @trim()
  @IsString()
  @Length(2, 200)
  sampleProduct: string;
  @ApiProperty() @trim() @IsString() @Length(10, 1000) reason: string;
  @ApiPropertyOptional({ description: 'Draft product to update automatically when approved' })
  @IsOptional()
  @IsUUID()
  productId?: string;
}
export class UpdateCatalogRequestDto extends PartialType(CatalogRequestDto) {}
export class BulkCatalogRequestDto {
  @ApiProperty({ type: [CatalogRequestDto] }) @IsArray() @ArrayMaxSize(50) requests: CatalogRequestDto[];
}
export const DECISIONS = ['approve', 'map', 'merge', 'revision', 'reject', 'review'] as const;
export class CatalogDecisionDto {
  @ApiProperty({ enum: DECISIONS }) @IsIn(DECISIONS) action: (typeof DECISIONS)[number];
  @ApiPropertyOptional({ description: 'Required for reject and revision; shown to the seller' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(1000)
  note?: string;
  @ApiPropertyOptional({ description: 'Approve: final name (edit & approve)' })
  @IsOptional()
  @trim()
  @IsString()
  @Length(2, 80)
  name?: string;
  @ApiPropertyOptional({ description: 'Approve subcategory: final parent' }) @IsOptional() @IsUUID() parentId?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(1000) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) imageUrl?: string;
  @ApiPropertyOptional({ description: 'Approve brand: only authorised sellers may use it' })
  @IsOptional()
  @IsBoolean()
  requiresAuthorization?: boolean;
  @ApiPropertyOptional({ description: 'Map: existing category id (category/subcategory requests)' })
  @IsOptional()
  @IsUUID()
  categoryId?: string;
  @ApiPropertyOptional({ description: 'Map: existing brand id (brand requests)' })
  @IsOptional()
  @IsUUID()
  brandId?: string;
  @ApiPropertyOptional({ description: 'Merge: the request this one duplicates' })
  @IsOptional()
  @IsUUID()
  mergeIntoId?: string;
}
export class CatalogRequestQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: REQUEST_TYPES }) @IsOptional() @IsIn(REQUEST_TYPES) type?: RequestType;
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn([...OPEN, 'approved', 'rejected', 'merged', 'cancelled', 'open', 'closed'])
  status?: string;
}
export class BrandDto {
  @ApiProperty() @trim() @IsString() @Length(2, 80) name: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(1000) description?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(512) logoUrl?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https', 'http'], require_protocol: true })
  @MaxLength(300)
  website?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() requiresAuthorization?: boolean;
}
export class UpdateBrandDto extends PartialType(BrandDto) {}
export const ATTRIBUTE_TYPES = ['text', 'number', 'select', 'boolean'] as const;
export class CategoryAttributeDto {
  @ApiProperty() @IsUUID() categoryId: string;
  @ApiProperty() @Matches(/^[a-z][a-z0-9_]{1,39}$/, { message: 'Key: lowercase letters, numbers and _' }) key: string;
  @ApiProperty() @trim() @IsString() @Length(1, 60) label: string;
  @ApiProperty({ enum: ['product', 'variant'] }) @IsIn(['product', 'variant']) level: 'product' | 'variant';
  @ApiProperty({ enum: ATTRIBUTE_TYPES }) @IsIn(ATTRIBUTE_TYPES) type: (typeof ATTRIBUTE_TYPES)[number];
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  options?: string[];
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(20) unit?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() required?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1000) position?: number;
}
export class UpdateCategoryAttributeDto extends PartialType(CategoryAttributeDto) {}

// ============================================================================================
// Rules every product must pass (used by ProductsService)
// ============================================================================================

export interface CategoryAttribute {
  id: string;
  categoryId: string;
  key: string;
  label: string;
  level: 'product' | 'variant';
  type: (typeof ATTRIBUTE_TYPES)[number];
  options: string[];
  unit: string | null;
  required: boolean;
  position: number;
}

@Injectable()
export class CatalogRulesService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** The seller's brand choice → a master brand id + display name. */
  async resolveBrand(
    vendor: { id: string; storeName: string },
    choice: { brandId?: string | null; brandMode?: 'own' | 'generic'; brand?: string | null },
    manager: EntityManager = this.dataSource.manager,
  ): Promise<{ brandId: string; brand: string } | { brandId: null; brand: string | null }> {
    if (choice.brandMode === 'generic') return this.generic(manager);
    if (choice.brandMode === 'own') {
      const [own] = (await manager.query(
        `INSERT INTO brands (name, slug, "normalizedName", "ownerVendorId", kind, description) VALUES ($1, $2, $3, $4, 'own', 'Own brand')
         ON CONFLICT ("ownerVendorId") WHERE "ownerVendorId" IS NOT NULL DO UPDATE SET "updatedAt" = brands."updatedAt" RETURNING id, name`,
        [vendor.storeName.slice(0, 80), slugify(vendor.storeName), normalizeName(vendor.storeName), vendor.id],
      )) as { id: string; name: string }[];
      return { brandId: own!.id, brand: own!.name };
    }
    if (choice.brandId) {
      const [b] = (await manager.query(`SELECT id, name, "isActive", "ownerVendorId" FROM brands WHERE id = $1`, [
        choice.brandId,
      ])) as {
        id: string;
        name: string;
        isActive: boolean;
        ownerVendorId: string | null;
      }[];
      if (!b || !b.isActive) throw new BadRequestException('That brand is not available');
      if (b.ownerVendorId && b.ownerVendorId !== vendor.id)
        throw new ForbiddenException("That is another store's own brand");
      return { brandId: b.id, brand: b.name };
    }
    if (choice.brand) {
      // Older clients / spreadsheets send a name: use the master brand if it exists.
      const [b] = (await manager.query(
        `SELECT id, name FROM brands WHERE "normalizedName" = $1 AND "ownerVendorId" IS NULL AND "isActive"`,
        [normalizeName(choice.brand)],
      )) as { id: string; name: string }[];
      if (b) return { brandId: b.id, brand: b.name };
      return { brandId: null, brand: null };
    }
    return { brandId: null, brand: null };
  }

  async generic(manager: EntityManager = this.dataSource.manager) {
    const [g] = (await manager.query(`SELECT id, name FROM brands WHERE kind = 'generic' LIMIT 1`)) as {
      id: string;
      name: string;
    }[];
    return { brandId: g!.id, brand: g!.name };
  }

  /** GST rates sellers may use. Others need a tax-rate request (Request center). */
  async allowedTaxRates(): Promise<number[]> {
    const [row] = (await this.dataSource.query(`SELECT value FROM site_settings WHERE key = 'taxRates'`)) as {
      value: { rates?: number[] };
    }[];
    return row?.value?.rates?.length ? row.value.rates : DEFAULT_TAX_RATES;
  }

  async assertTaxRate(rate: number | undefined): Promise<void> {
    if (rate === undefined) return;
    const allowed = await this.allowedTaxRates();
    if (!allowed.some((r) => Math.abs(r - rate) < 0.001)) {
      throw new BadRequestException(
        `GST ${rate}% is not set up. Use one of ${allowed.join(', ')}%, or ask for it in Request center → Tax rate.`,
      );
    }
  }

  /** Attributes for a category, including its parents' (parent first). */
  async attributesFor(
    categoryId: string | null,
    manager: EntityManager = this.dataSource.manager,
  ): Promise<CategoryAttribute[]> {
    if (!categoryId) return [];
    return (await manager.query(
      `WITH RECURSIVE chain AS (SELECT id, "parentId", 0 AS depth FROM categories WHERE id = $1
         UNION ALL SELECT c.id, c."parentId", chain.depth + 1 FROM categories c JOIN chain ON c.id = chain."parentId" WHERE chain.depth < 10)
       SELECT a.* FROM category_attributes a JOIN chain ON chain.id = a."categoryId" ORDER BY chain.depth DESC, a.position, a.label`,
      [categoryId],
    )) as CategoryAttribute[];
  }

  /**
   * Can this product go to review / live? Category must be active and the most specific one
   * (a subcategory when the category has them); the brand usable by this seller; no catalog request
   * still open; required category attributes filled.
   */
  async assertSubmittable(
    vendorId: string,
    p: {
      id?: string;
      categoryId: string | null;
      brandId: string | null;
      specs: Record<string, string>;
      variants: { sku: string; attributes?: Record<string, string> }[];
    },
    manager: EntityManager = this.dataSource.manager,
  ): Promise<void> {
    if (p.id) {
      const open = (await manager.query(
        `SELECT r.type, r.name FROM product_catalog_requests pcr JOIN catalog_requests r ON r.id = pcr."requestId" WHERE pcr."productId" = $1 AND r.status IN ('pending', 'under_review', 'revision_required')`,
        [p.id],
      )) as { type: RequestType; name: string }[];
      if (open.length) {
        throw new BadRequestException(
          `Waiting for the marketplace to approve: ${open.map((o) => `${TYPE_LABEL[o.type]} "${o.name}"`).join(', ')}. Save as a draft for now.`,
        );
      }
    }
    if (!p.categoryId) throw new BadRequestException('Choose a category (or request a new one and save as a draft)');
    const [cat] = (await manager.query(
      `SELECT c."isActive", (SELECT COUNT(*)::int FROM categories ch WHERE ch."parentId" = c.id AND ch."isActive") AS children FROM categories c WHERE c.id = $1`,
      [p.categoryId],
    )) as { isActive: boolean; children: number }[];
    if (!cat?.isActive)
      throw new BadRequestException('This category is no longer open for new listings. Choose another one.');
    if (cat.children > 0) throw new BadRequestException('Choose a subcategory');
    if (p.brandId) {
      const [b] = (await manager.query(
        `SELECT b."isActive", b."requiresAuthorization", b."ownerVendorId", b.name,
                EXISTS (SELECT 1 FROM brand_authorizations a WHERE a."brandId" = b.id AND a."vendorId" = $2) AS authorized
           FROM brands b WHERE b.id = $1`,
        [p.brandId, vendorId],
      )) as {
        isActive: boolean;
        requiresAuthorization: boolean;
        ownerVendorId: string | null;
        name: string;
        authorized: boolean;
      }[];
      if (!b?.isActive) throw new BadRequestException('This brand is not available any more');
      if (b.ownerVendorId && b.ownerVendorId !== vendorId)
        throw new ForbiddenException("That is another store's own brand");
      if (b.requiresAuthorization && !b.ownerVendorId && !b.authorized) {
        throw new ForbiddenException(
          `Only authorised sellers can list "${b.name}". Request brand authorization with your dealership or distributor document.`,
        );
      }
    }
    const attrs = await this.attributesFor(p.categoryId, manager);
    const missing: string[] = [];
    for (const a of attrs.filter((x) => x.required)) {
      if (a.level === 'product' && !p.specs?.[a.key]?.trim()) missing.push(a.label);
      if (a.level === 'variant') {
        const bad = p.variants.filter((v) => !variantValue(v.attributes, a)?.trim()).map((v) => v.sku);
        if (bad.length) missing.push(`${a.label} (variants ${bad.slice(0, 3).join(', ')})`);
      }
    }
    for (const a of attrs.filter((x) => x.type === 'select' && x.options.length)) {
      const values = a.level === 'product' ? [p.specs?.[a.key]] : p.variants.map((v) => variantValue(v.attributes, a));
      const wrong = values.filter((v): v is string => Boolean(v) && !a.options.includes(v!));
      if (wrong.length) throw new BadRequestException(`${a.label} must be one of: ${a.options.join(', ')}`);
    }
    if (missing.length) throw new BadRequestException(`Fill in the details this category needs: ${missing.join(', ')}`);
  }

  /** Throws unless every id is an open request this seller made or joined. */
  async assertRequestsLinkable(vendorId: string, requestIds: string[]): Promise<void> {
    if (!requestIds.length) return;
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM catalog_requests r WHERE r.id = ANY($1) AND r.status IN ('pending', 'under_review', 'revision_required')
         AND (r."vendorId" = $2 OR EXISTS (SELECT 1 FROM catalog_request_requesters x WHERE x."requestId" = r.id AND x."vendorId" = $2))`,
      [requestIds, vendorId],
    )) as { n: number }[];
    if (n !== new Set(requestIds).size) throw new BadRequestException('Unknown or closed catalog request');
  }

  /** Links a draft to requests (the seller's own, or ones they joined by requesting the same thing). */
  async linkRequests(manager: EntityManager, vendorId: string, productId: string, requestIds: string[]) {
    if (!requestIds.length) return;
    const ok = (await manager.query(
      `SELECT r.id FROM catalog_requests r WHERE r.id = ANY($1) AND r.status IN ('pending', 'under_review', 'revision_required')
         AND (r."vendorId" = $2 OR EXISTS (SELECT 1 FROM catalog_request_requesters x WHERE x."requestId" = r.id AND x."vendorId" = $2))`,
      [requestIds, vendorId],
    )) as { id: string }[];
    if (ok.length !== new Set(requestIds).size) throw new BadRequestException('Unknown or closed catalog request');
    for (const r of ok) {
      await manager.query(
        `INSERT INTO product_catalog_requests ("productId", "requestId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [productId, r.id],
      );
    }
  }
}

// ============================================================================================
// Catalog requests
// ============================================================================================

interface RequestRow {
  id: string;
  number: string;
  type: RequestType;
  vendorId: string;
  name: string;
  normalizedName: string;
  parentId: string | null;
  brandId: string | null;
  description: string;
  imageUrl: string | null;
  website: string | null;
  sampleProduct: string;
  reason: string;
  status: (typeof OPEN)[number] | 'approved' | 'rejected' | 'merged' | 'cancelled';
  adminNote: string | null;
  resolvedCategoryId: string | null;
  resolvedBrandId: string | null;
  mapped: boolean;
  mergedIntoId: string | null;
}

const MAX_DOC_BYTES = 8 * 1024 * 1024;

@Injectable()
export class CatalogRequestsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly commission: CommissionService,
  ) {}

  // ---------- duplicate detection ----------

  /** Existing entries and open requests that look like `name` (shown before a seller submits). */
  async similar(type: 'category' | 'subcategory' | 'brand', name: string, parentId?: string) {
    const n = normalizeName(name);
    if (n.length < 2) return { existing: [], requests: [] };
    const prefix = `${n.slice(0, 3)}%`;
    const existing =
      type === 'brand'
        ? ((await this.dataSource.query(
            `SELECT id, name, "normalizedName" AS n, "isActive", "requiresAuthorization" FROM brands
              WHERE "ownerVendorId" IS NULL AND kind = 'brand' AND ("normalizedName" LIKE $1 OR "normalizedName" LIKE $2 OR $3::text LIKE '%' || "normalizedName" || '%') LIMIT 200`,
            [prefix, `%${n}%`, n],
          )) as { id: string; name: string; n: string; isActive: boolean }[])
        : ((await this.dataSource.query(
            `SELECT c.id, c.name, REGEXP_REPLACE(LOWER(c.name), '[^a-z0-9]', '', 'g') AS n, c."isActive", c."parentId", p.name AS "parentName"
               FROM categories c LEFT JOIN categories p ON p.id = c."parentId"
              WHERE ($3::uuid IS NULL OR c."parentId" = $3 OR c."parentId" IS NULL OR $4::boolean)
                AND (REGEXP_REPLACE(LOWER(c.name), '[^a-z0-9]', '', 'g') LIKE $1 OR REGEXP_REPLACE(LOWER(c.name), '[^a-z0-9]', '', 'g') LIKE $2) LIMIT 200`,
            [prefix, `%${n}%`, parentId ?? null, type === 'category'],
          )) as { id: string; name: string; n: string; isActive: boolean }[]);
    const requests = (await this.dataSource.query(
      `SELECT id, number, name, "normalizedName" AS n, status, type FROM catalog_requests
        WHERE type = $1 AND status IN ('pending', 'under_review', 'revision_required') AND ("normalizedName" LIKE $2 OR "normalizedName" LIKE $3) LIMIT 100`,
      [type, prefix, `%${n}%`],
    )) as { id: string; number: string; name: string; n: string; status: string }[];
    const strip = <T extends { n: string }>(rows: T[]) =>
      rows
        .filter((r) => similar(n, r.n))
        .sort((a, b) => distance(n, a.n) - distance(n, b.n))
        .slice(0, 8)
        .map(({ n: rn, ...r }) => ({ ...r, exact: rn === n }));
    return { existing: strip(existing), requests: strip(requests) };
  }

  // ---------- seller ----------

  async create(vendor: VendorContext, actor: AuthUser, dto: CatalogRequestDto) {
    return this.dataSource.transaction(async (m) => {
      let name = dto.name ?? '';
      if (dto.type === 'subcategory') {
        const [parent] = (await m.query(`SELECT id, "isActive", "parentId" FROM categories WHERE id = $1`, [
          dto.parentId,
        ])) as {
          isActive: boolean;
          parentId: string | null;
        }[];
        if (!parent?.isActive) throw new BadRequestException('Choose an active parent category');
      }
      if (dto.type === 'brand_authorization') {
        const [b] = (await m.query(`SELECT name, "requiresAuthorization", "isActive" FROM brands WHERE id = $1`, [
          dto.brandId,
        ])) as {
          name: string;
          requiresAuthorization: boolean;
          isActive: boolean;
        }[];
        if (!b?.isActive) throw new BadRequestException('Brand not found');
        if (!b.requiresAuthorization)
          throw new BadRequestException('Anyone can list this brand: no authorization needed');
        const [has] = (await m.query(`SELECT 1 FROM brand_authorizations WHERE "brandId" = $1 AND "vendorId" = $2`, [
          dto.brandId,
          vendor.id,
        ])) as unknown[];
        if (has) throw new BadRequestException('You are already authorised for this brand');
        name = b.name;
      }
      const normalized = normalizeName(name);
      if (dto.imageUrl) this.storage.assertOwnUrls([dto.imageUrl]);

      if (dto.type !== 'brand_authorization') {
        // Already exists? Point the seller to it instead of creating a request.
        const exists =
          dto.type === 'brand'
            ? ((await m.query(
                `SELECT id, name FROM brands WHERE "normalizedName" = $1 AND "ownerVendorId" IS NULL AND "isActive"`,
                [normalized],
              )) as { id: string; name: string }[])
            : ((await m.query(
                `SELECT id, name FROM categories WHERE REGEXP_REPLACE(LOWER(name), '[^a-z0-9]', '', 'g') = $1 AND "isActive" AND ($2::uuid IS NULL OR "parentId" = $2)`,
                [normalized, dto.type === 'subcategory' ? dto.parentId : null],
              )) as { id: string; name: string }[]);
        if (exists[0]) {
          throw new BadRequestException({
            message: `"${exists[0].name}" already exists. Choose it from the list instead of requesting it.`,
            existingId: exists[0].id,
          });
        }
        // Someone already asked for the same thing: join their request (merged) instead of duplicating it.
        const [open] = (await m.query(
          `SELECT * FROM catalog_requests WHERE type = $1 AND "normalizedName" = $2 AND status IN ('pending', 'under_review', 'revision_required')
             AND ($3::uuid IS NULL OR "parentId" = $3) LIMIT 1`,
          [dto.type, normalized, dto.type === 'subcategory' ? dto.parentId : null],
        )) as RequestRow[];
        if (open) {
          if (open.vendorId !== vendor.id) {
            await m.query(
              `INSERT INTO catalog_request_requesters ("requestId", "vendorId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
              [open.id, vendor.id],
            );
            await this.log(
              m,
              open.id,
              'joined',
              null,
              null,
              `${vendor.storeName} asked for the same ${TYPE_LABEL[dto.type]}: ${dto.reason}`,
              actor.id,
              'vendor',
            );
          }
          if (dto.productId) await this.linkProduct(m, vendor.id, dto.productId, open.id);
          return { ...(await this.get(open.id, m)), joined: open.vendorId !== vendor.id };
        }
      }
      const [{ n }] = (await m.query(
        `SELECT COUNT(*)::int AS n FROM catalog_requests WHERE "vendorId" = $1 AND status IN ('pending', 'under_review', 'revision_required')`,
        [vendor.id],
      )) as {
        n: number;
      }[];
      if (n >= 30) throw new BadRequestException('You have 30 open requests. Wait for some to be reviewed first.');
      const number = `CR-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${randomUUID().slice(0, 5).toUpperCase()}`;
      const [row] = (await m.query(
        `INSERT INTO catalog_requests (number, type, "vendorId", name, "normalizedName", "parentId", "brandId", description, "imageUrl", website, "sampleProduct", reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
        [
          number,
          dto.type,
          vendor.id,
          name,
          normalized,
          dto.type === 'subcategory' ? dto.parentId : null,
          dto.type === 'brand_authorization' ? dto.brandId : null,
          dto.description,
          dto.imageUrl ?? null,
          dto.website ?? null,
          dto.sampleProduct,
          dto.reason,
        ],
      )) as { id: string }[];
      await this.log(m, row!.id, 'submitted', null, 'pending', dto.reason, actor.id, 'vendor');
      if (dto.productId) await this.linkProduct(m, vendor.id, dto.productId, row!.id);
      void this.notifications.toStaff({
        type: 'catalog.request',
        title: `New ${TYPE_LABEL[dto.type]} request: ${name}`,
        body: `${vendor.storeName} · ${dto.sampleProduct}`,
        link: `/catalog/requests?id=${row!.id}`,
      });
      return { ...(await this.get(row!.id, m)), joined: false };
    });
  }

  /** Several missing entries at once (bulk product uploads). Each item reports its own result. */
  async createMany(vendor: VendorContext, actor: AuthUser, requests: CatalogRequestDto[]) {
    const results: { index: number; id?: string; number?: string; joined?: boolean; error?: string }[] = [];
    for (const [index, dto] of requests.entries()) {
      try {
        const r = await this.create(vendor, actor, dto);
        results.push({ index, id: r.id, number: r.number, joined: r.joined });
      } catch (err) {
        const msg = (err as { response?: { message?: string } }).response?.message ?? (err as Error).message;
        results.push({ index, error: Array.isArray(msg) ? msg.join(', ') : String(msg) });
      }
    }
    return { created: results.filter((r) => r.id).length, results };
  }

  private async linkProduct(m: EntityManager, vendorId: string, productId: string, requestId: string) {
    const [p] = (await m.query(`SELECT status FROM products WHERE id = $1 AND "vendorId" = $2`, [
      productId,
      vendorId,
    ])) as { status: string }[];
    if (!p) throw new NotFoundException('Product not found');
    if (p.status !== 'draft' && p.status !== 'rejected')
      throw new BadRequestException('Only draft products can wait for a catalog request');
    await m.query(
      `INSERT INTO product_catalog_requests ("productId", "requestId") VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [productId, requestId],
    );
  }

  async mine(vendorId: string, q: CatalogRequestQueryDto) {
    return this.list(q, vendorId);
  }

  /** The seller fixes a request after "revision required" (or edits a pending one). */
  async update(vendor: VendorContext, actor: AuthUser, id: string, dto: UpdateCatalogRequestDto) {
    const r = await this.row(id);
    if (r.vendorId !== vendor.id) throw new NotFoundException('Request not found');
    if (!['pending', 'revision_required'].includes(r.status))
      throw new BadRequestException('This request can no longer be changed');
    if (dto.imageUrl) this.storage.assertOwnUrls([dto.imageUrl]);
    const fields: Record<string, unknown> = {};
    for (const k of ['description', 'imageUrl', 'website', 'sampleProduct', 'reason'] as const)
      if (dto[k] !== undefined) fields[k] = dto[k];
    if (dto.name && r.type !== 'brand_authorization')
      Object.assign(fields, { name: dto.name, normalizedName: normalizeName(dto.name) });
    if (dto.parentId && r.type === 'subcategory') fields.parentId = dto.parentId;
    const entries = Object.entries(fields);
    await this.dataSource.transaction(async (m) => {
      if (entries.length) {
        await m.query(
          `UPDATE catalog_requests SET ${entries.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, status = 'pending', "updatedAt" = now() WHERE id = $1`,
          [id, ...entries.map(([, v]) => v)],
        );
      } else await m.query(`UPDATE catalog_requests SET status = 'pending', "updatedAt" = now() WHERE id = $1`, [id]);
      await this.log(
        m,
        id,
        r.status === 'revision_required' ? 'resubmitted' : 'edited',
        r.status,
        'pending',
        dto.reason ?? null,
        actor.id,
        'vendor',
      );
    });
    if (r.status === 'revision_required') {
      void this.notifications.toStaff({
        type: 'catalog.request',
        title: `Request ${r.number} resubmitted`,
        body: r.name,
        link: `/catalog/requests?id=${id}`,
      });
    }
    return this.get(id);
  }

  async cancel(vendor: VendorContext, actor: AuthUser, id: string) {
    const r = await this.row(id);
    if (r.vendorId !== vendor.id) throw new NotFoundException('Request not found');
    if (!(OPEN as readonly string[]).includes(r.status))
      throw new BadRequestException('This request is already closed');
    await this.dataSource.transaction(async (m) => {
      await m.query(`UPDATE catalog_requests SET status = 'cancelled', "updatedAt" = now() WHERE id = $1`, [id]);
      await m.query(
        `DELETE FROM product_catalog_requests WHERE "requestId" = $1 AND "productId" IN (SELECT id FROM products WHERE "vendorId" = $2)`,
        [id, vendor.id],
      );
      await this.log(m, id, 'cancelled', r.status, 'cancelled', null, actor.id, 'vendor');
    });
    return this.get(id);
  }

  async addDocument(vendor: VendorContext, id: string, file: Express.Multer.File | undefined) {
    const r = await this.row(id);
    if (r.vendorId !== vendor.id) throw new NotFoundException('Request not found');
    if (!(OPEN as readonly string[]).includes(r.status)) throw new BadRequestException('This request is closed');
    if (!this.storage.enabled) throw new BadRequestException('File storage is not configured');
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file');
    if (file.size > MAX_DOC_BYTES) throw new BadRequestException('The file must be at most 8 MB');
    const isPdf = file.buffer.subarray(0, 5).toString('latin1') === '%PDF-';
    const img = isPdf ? null : detectImage(file.buffer);
    if (!isPdf && !img) throw new BadRequestException('Upload a PDF, JPEG, PNG or WebP file');
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM catalog_request_documents WHERE "requestId" = $1`,
      [id],
    )) as { n: number }[];
    if (n >= 5) throw new BadRequestException('At most 5 documents per request');
    const ext = isPdf ? 'pdf' : img!.ext;
    const key = `private/catalog-requests/${id}/${randomUUID()}.${ext}`;
    await this.storage.putPrivate(key, file.buffer, isPdf ? 'application/pdf' : img!.mime);
    await this.dataSource.query(
      `INSERT INTO catalog_request_documents ("requestId", "fileKey", "fileName", "contentType", size) VALUES ($1, $2, $3, $4, $5)`,
      [
        id,
        key,
        (file.originalname || `document.${ext}`).replace(/[^\w.\- ]+/g, '_').slice(0, 200),
        isPdf ? 'application/pdf' : img!.mime,
        file.size,
      ],
    );
    return this.get(id);
  }

  async streamDocument(requestId: string, docId: string, vendorId: string | null, res: Response) {
    const [d] = (await this.dataSource.query(
      `SELECT d.*, r."vendorId" FROM catalog_request_documents d JOIN catalog_requests r ON r.id = d."requestId" WHERE d.id = $1 AND d."requestId" = $2`,
      [docId, requestId],
    )) as { fileKey: string; fileName: string; contentType: string; vendorId: string }[];
    if (!d || (vendorId && d.vendorId !== vendorId)) throw new NotFoundException('Document not found');
    res.set({
      'Content-Type': d.contentType,
      'Content-Disposition': `inline; filename="${d.fileName.replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
    res.send(await this.storage.read(d.fileKey));
  }

  // ---------- staff ----------

  async list(q: CatalogRequestQueryDto, vendorId?: string) {
    const where = ['1=1'];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (vendorId)
      add(
        `(r."vendorId" = ? OR EXISTS (SELECT 1 FROM catalog_request_requesters x WHERE x."requestId" = r.id AND x."vendorId" = ?))`,
        vendorId,
      );
    if (q.type) add(`r.type = ?`, q.type);
    if (q.status === 'open') where.push(`r.status IN ('pending', 'under_review', 'revision_required')`);
    else if (q.status === 'closed') where.push(`r.status IN ('approved', 'rejected', 'merged', 'cancelled')`);
    else if (q.status) add(`r.status = ?::catalog_request_status`, q.status);
    if (q.search) add(`(r.name ILIKE ? OR r.number ILIKE ? OR v."storeName" ILIKE ?)`, `%${q.search}%`);
    const base = `FROM catalog_requests r JOIN vendors v ON v.id = r."vendorId" LEFT JOIN categories pc ON pc.id = r."parentId" WHERE ${where.join(' AND ')}`;
    const [{ total }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS total ${base}`, params)) as {
      total: number;
    }[];
    const items = await this.dataSource.query(
      `SELECT r.id, r.number, r.type, r.name, r.status, r."createdAt", r."updatedAt", r."sampleProduct", r."adminNote", r.mapped,
              v."storeName", pc.name AS "parentName",
              (SELECT COUNT(*)::int FROM catalog_request_requesters x WHERE x."requestId" = r.id) AS "alsoRequested",
              (SELECT COUNT(*)::int FROM product_catalog_requests p WHERE p."requestId" = r.id) AS products
         ${base} ORDER BY (r.status IN ('pending', 'under_review', 'revision_required')) DESC, r."createdAt" ASC
        LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    );
    return paginate(items as unknown[], total, q);
  }

  async stats() {
    const rows = (await this.dataSource.query(
      `SELECT status, type, COUNT(*)::int AS n FROM catalog_requests GROUP BY status, type`,
    )) as { status: string; type: string; n: number }[];
    const by = (f: (r: { status: string; type: string }) => boolean) => rows.filter(f).reduce((s, r) => s + r.n, 0);
    return {
      pending: by((r) => r.status === 'pending' || r.status === 'under_review'),
      revisionRequired: by((r) => r.status === 'revision_required'),
      approved: by((r) => r.status === 'approved'),
      rejected: by((r) => r.status === 'rejected'),
      merged: by((r) => r.status === 'merged'),
      openByType: Object.fromEntries(
        REQUEST_TYPES.map((t) => [t, by((r) => r.type === t && (OPEN as readonly string[]).includes(r.status))]),
      ),
    };
  }

  async get(id: string, m: EntityManager = this.dataSource.manager) {
    const [r] = (await m.query(
      `SELECT r.*, v."storeName", v.slug AS "vendorSlug", pc.name AS "parentName", b.name AS "brandName",
              rc.name AS "resolvedCategoryName", rb.name AS "resolvedBrandName", mi.number AS "mergedIntoNumber"
         FROM catalog_requests r JOIN vendors v ON v.id = r."vendorId"
         LEFT JOIN categories pc ON pc.id = r."parentId" LEFT JOIN brands b ON b.id = r."brandId"
         LEFT JOIN categories rc ON rc.id = r."resolvedCategoryId" LEFT JOIN brands rb ON rb.id = r."resolvedBrandId"
         LEFT JOIN catalog_requests mi ON mi.id = r."mergedIntoId"
        WHERE r.id = $1`,
      [id],
    )) as (RequestRow & Record<string, unknown>)[];
    if (!r) throw new NotFoundException('Request not found');
    const [history, documents, requesters, products] = await Promise.all([
      m.query(
        `SELECT h.action, h."fromStatus", h."toStatus", h.note, h."actorRole", h."createdAt", TRIM(CONCAT(u."firstName", ' ', u."lastName")) AS actor
           FROM catalog_request_history h LEFT JOIN users u ON u.id = h."actorId" WHERE h."requestId" = $1 ORDER BY h."createdAt"`,
        [id],
      ),
      m.query(
        `SELECT id, "fileName", "contentType", size, "createdAt" FROM catalog_request_documents WHERE "requestId" = $1 ORDER BY "createdAt"`,
        [id],
      ),
      m.query(
        `SELECT v.id, v."storeName", x."createdAt" FROM catalog_request_requesters x JOIN vendors v ON v.id = x."vendorId" WHERE x."requestId" = $1`,
        [id],
      ),
      m.query(
        `SELECT p.id, p.name, p.status, p."vendorId" FROM product_catalog_requests pcr JOIN products p ON p.id = pcr."productId" WHERE pcr."requestId" = $1`,
        [id],
      ),
    ]);
    return { ...r, history, documents, requesters, products };
  }

  /**
   * Staff decisions. approve (optionally with edits) creates the category / subcategory / brand
   * (or the authorization); map points the request at an existing entry; merge closes a duplicate
   * request into another; revision asks the seller for more; reject closes it with a reason.
   * Approve / map fill in every linked draft (of every seller who asked) automatically.
   */
  async decide(id: string, dto: CatalogDecisionDto, actor: AuthUser) {
    const r = await this.row(id);
    if (!(OPEN as readonly string[]).includes(r.status))
      throw new BadRequestException('This request is already closed');
    const note = dto.note?.trim();
    if ((dto.action === 'reject' || dto.action === 'revision') && (!note || note.length < 5)) {
      throw new BadRequestException('Tell the seller why (at least 5 characters)');
    }
    const outcome = await this.dataSource.transaction(async (m) => {
      if (dto.action === 'review') {
        await m.query(
          `UPDATE catalog_requests SET status = 'under_review', "reviewedById" = $2, "updatedAt" = now() WHERE id = $1`,
          [id, actor.id],
        );
        await this.log(m, id, 'under_review', r.status, 'under_review', note ?? null, actor.id, 'admin');
        return { status: 'under_review' as const };
      }
      if (dto.action === 'revision') {
        await m.query(
          `UPDATE catalog_requests SET status = 'revision_required', "adminNote" = $2, "reviewedById" = $3, "updatedAt" = now() WHERE id = $1`,
          [id, note, actor.id],
        );
        await this.log(m, id, 'revision_requested', r.status, 'revision_required', note!, actor.id, 'admin');
        return { status: 'revision_required' as const };
      }
      if (dto.action === 'reject') {
        await this.close(m, r, 'rejected', note!, actor);
        await m.query(`DELETE FROM product_catalog_requests WHERE "requestId" = $1`, [id]);
        return { status: 'rejected' as const };
      }
      if (dto.action === 'merge') {
        if (!dto.mergeIntoId || dto.mergeIntoId === id)
          throw new BadRequestException('Choose the request this one duplicates');
        const target = await this.row(dto.mergeIntoId, m);
        if (target.type !== r.type || !(OPEN as readonly string[]).includes(target.status))
          throw new BadRequestException('Merge into an open request of the same type');
        // Everyone who asked (and their drafts) moves to the surviving request.
        await m.query(
          `INSERT INTO catalog_request_requesters ("requestId", "vendorId") SELECT $1, v FROM (SELECT $2::uuid AS v UNION SELECT "vendorId" FROM catalog_request_requesters WHERE "requestId" = $3) s
            WHERE v <> (SELECT "vendorId" FROM catalog_requests WHERE id = $1) ON CONFLICT DO NOTHING`,
          [target.id, r.vendorId, id],
        );
        await m.query(
          `INSERT INTO product_catalog_requests ("productId", "requestId") SELECT "productId", $1 FROM product_catalog_requests WHERE "requestId" = $2 ON CONFLICT DO NOTHING`,
          [target.id, id],
        );
        await m.query(`DELETE FROM product_catalog_requests WHERE "requestId" = $1`, [id]);
        await m.query(
          `UPDATE catalog_requests SET status = 'merged', "mergedIntoId" = $2, "reviewedById" = $3, "reviewedAt" = now(), "updatedAt" = now() WHERE id = $1`,
          [id, target.id, actor.id],
        );
        await this.log(
          m,
          id,
          'merged',
          r.status,
          'merged',
          `Merged into ${target.number}${note ? `: ${note}` : ''}`,
          actor.id,
          'admin',
        );
        await this.log(
          m,
          target.id,
          'merged_in',
          null,
          null,
          `${r.number} merged into this request`,
          actor.id,
          'admin',
        );
        return { status: 'merged' as const, mergedInto: target };
      }

      // approve / map → a category or brand id, then update linked drafts
      let categoryId: string | null = null;
      let brandId: string | null = null;
      let label = r.name;
      if (r.type === 'brand_authorization') {
        if (dto.action === 'map') throw new BadRequestException('Brand authorizations are approved or rejected');
        await m.query(
          `INSERT INTO brand_authorizations ("brandId", "vendorId", "approvedById") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [r.brandId, r.vendorId, actor.id],
        );
        brandId = r.brandId;
      } else if (dto.action === 'map') {
        if (r.type === 'brand') {
          const [b] = (await m.query(
            `SELECT id, name FROM brands WHERE id = $1 AND "isActive" AND "ownerVendorId" IS NULL`,
            [dto.brandId],
          )) as { id: string; name: string }[];
          if (!b) throw new BadRequestException('Choose an active brand to map to');
          brandId = b.id;
          label = b.name;
        } else {
          const [c] = (await m.query(`SELECT id, name, "parentId" FROM categories WHERE id = $1 AND "isActive"`, [
            dto.categoryId,
          ])) as { id: string; name: string; parentId: string | null }[];
          if (!c) throw new BadRequestException('Choose an active category to map to');
          categoryId = c.id;
          label = c.name;
        }
      } else if (r.type === 'brand') {
        const name = dto.name ?? r.name;
        const n = normalizeName(name);
        const [dup] = (await m.query(
          `SELECT name FROM brands WHERE "normalizedName" = $1 AND "ownerVendorId" IS NULL`,
          [n],
        )) as { name: string }[];
        if (dup) throw new BadRequestException(`"${dup.name}" already exists: use "Map to existing" instead`);
        if (dto.imageUrl) this.storage.assertOwnUrls([dto.imageUrl]);
        const [b] = (await m.query(
          `INSERT INTO brands (name, slug, "normalizedName", description, "logoUrl", website, "requiresAuthorization", "createdById")
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
          [
            name,
            slugify(name),
            n,
            dto.description ?? r.description,
            dto.imageUrl ?? r.imageUrl,
            r.website,
            dto.requiresAuthorization ?? false,
            actor.id,
          ],
        )) as { id: string }[];
        brandId = b!.id;
        label = name;
        // The requesting sellers proved the brand: authorise them if it is restricted.
        if (dto.requiresAuthorization) {
          await m.query(
            `INSERT INTO brand_authorizations ("brandId", "vendorId", "approvedById")
             SELECT $1, v, $3 FROM (SELECT $2::uuid AS v UNION SELECT "vendorId" FROM catalog_request_requesters WHERE "requestId" = $4) s ON CONFLICT DO NOTHING`,
            [brandId, r.vendorId, actor.id, id],
          );
        }
      } else {
        const name = dto.name ?? r.name;
        const parentId = r.type === 'subcategory' ? (dto.parentId ?? r.parentId) : null;
        if (r.type === 'subcategory') {
          const [p] = (await m.query(`SELECT 1 FROM categories WHERE id = $1 AND "isActive"`, [parentId])) as unknown[];
          if (!p) throw new BadRequestException('The parent category is missing or inactive');
        }
        const [dup] = (await m.query(
          `SELECT name FROM categories WHERE REGEXP_REPLACE(LOWER(name), '[^a-z0-9]', '', 'g') = $1 AND "parentId" IS NOT DISTINCT FROM $2`,
          [normalizeName(name), parentId],
        )) as { name: string }[];
        if (dup) throw new BadRequestException(`"${dup.name}" already exists here: use "Map to existing" instead`);
        if (dto.imageUrl) this.storage.assertOwnUrls([dto.imageUrl]);
        const [c] = (await m.query(
          `INSERT INTO categories (name, slug, "parentId", "imageUrl", position, "isActive") VALUES ($1, $2, $3, $4, 0, true) RETURNING id`,
          [name, slugify(name), parentId, dto.imageUrl ?? r.imageUrl],
        )) as { id: string }[];
        categoryId = c!.id;
        label = name;
      }
      await m.query(
        `UPDATE catalog_requests SET status = 'approved', mapped = $2, "resolvedCategoryId" = $3, "resolvedBrandId" = $4, "adminNote" = $5, "reviewedById" = $6, "reviewedAt" = now(), "updatedAt" = now() WHERE id = $1`,
        [id, dto.action === 'map', categoryId, brandId, note ?? null, actor.id],
      );
      await this.log(
        m,
        id,
        dto.action === 'map' ? 'mapped' : 'approved',
        r.status,
        'approved',
        dto.action === 'map' ? `Mapped to "${label}"${note ? `: ${note}` : ''}` : (note ?? null),
        actor.id,
        'admin',
      );

      // Fill in every linked draft.
      const linked = (await m.query(`SELECT "productId" FROM product_catalog_requests WHERE "requestId" = $1`, [
        id,
      ])) as { productId: string }[];
      const productIds = linked.map((l) => l.productId);
      if (productIds.length && categoryId) {
        await m.query(`UPDATE products SET "categoryId" = $2 WHERE id = ANY($1) AND status IN ('draft', 'rejected')`, [
          productIds,
          categoryId,
        ]);
      }
      if (productIds.length && brandId && r.type === 'brand') {
        await m.query(
          `UPDATE products SET "brandId" = $2, brand = (SELECT name FROM brands WHERE id = $2) WHERE id = ANY($1) AND status IN ('draft', 'rejected')`,
          [productIds, brandId],
        );
      }
      await m.query(`DELETE FROM product_catalog_requests WHERE "requestId" = $1`, [id]);
      return { status: 'approved' as const, label, productIds, categoryId };
    });

    if (outcome.status === 'approved' && outcome.categoryId && outcome.productIds.length) {
      // New category → its commission rule may differ: re-price the updated drafts.
      await this.commission.reprice(outcome.productIds).catch(() => undefined);
    }
    this.audit.record({
      action: `catalog_request.${dto.action}`,
      entityType: 'catalog_request',
      entityId: id,
      metadata: { by: actor.id, ...dto },
    });
    await this.notifyRequesters(
      r,
      outcome.status,
      note,
      outcome.status === 'approved' ? outcome.label : undefined,
      outcome.status === 'merged' ? outcome.mergedInto.number : undefined,
    );
    return this.get(id);
  }

  history(q: PaginationQueryDto) {
    return this.dataSource
      .query(
        `SELECT h.id::text, h.action, h."fromStatus", h."toStatus", h.note, h."actorRole", h."createdAt", r.id AS "requestId", r.number, r.type, r.name,
                v."storeName", TRIM(CONCAT(u."firstName", ' ', u."lastName")) AS actor, COUNT(*) OVER()::int AS total
           FROM catalog_request_history h JOIN catalog_requests r ON r.id = h."requestId" JOIN vendors v ON v.id = r."vendorId" LEFT JOIN users u ON u.id = h."actorId"
          ${q.search ? `WHERE r.name ILIKE $1 OR r.number ILIKE $1 OR v."storeName" ILIKE $1` : ''}
          ORDER BY h."createdAt" DESC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
        q.search ? [`%${q.search}%`] : [],
      )
      .then((rows: Record<string, unknown>[]) =>
        paginate(
          rows.map(({ total: _t, ...x }) => x),
          Number(rows[0]?.total ?? 0),
          q,
        ),
      );
  }

  // ---------- helpers ----------

  private async close(m: EntityManager, r: RequestRow, status: 'rejected', note: string, actor: AuthUser) {
    await m.query(
      `UPDATE catalog_requests SET status = $2, "adminNote" = $3, "reviewedById" = $4, "reviewedAt" = now(), "updatedAt" = now() WHERE id = $1`,
      [r.id, status, note, actor.id],
    );
    await this.log(m, r.id, status, r.status, status, note, actor.id, 'admin');
  }

  private async notifyRequesters(
    r: RequestRow,
    status: string,
    note: string | undefined,
    label?: string,
    mergedInto?: string,
  ) {
    const owners = (await this.dataSource.query(
      `SELECT DISTINCT v."ownerId", v."contactEmail" FROM vendors v WHERE v.id = $1 OR v.id IN (SELECT "vendorId" FROM catalog_request_requesters WHERE "requestId" = $2)`,
      [r.vendorId, r.id],
    )) as { ownerId: string; contactEmail: string }[];
    const what = `${TYPE_LABEL[r.type]} "${r.name}"`;
    const copy: Record<string, { title: string; body: string } | undefined> = {
      approved: {
        title: r.type === 'brand_authorization' ? `You can now list "${r.name}"` : `Your ${what} request is approved`,
        body: `${label && label !== r.name ? `It was added as "${label}". ` : ''}Your waiting drafts were updated: review and submit them.`,
      },
      rejected: { title: `Your ${what} request was not approved`, body: note ?? '' },
      revision_required: { title: `Please update your ${what} request`, body: note ?? '' },
      merged: {
        title: `Your ${what} request was combined with ${mergedInto}`,
        body: 'Another seller asked for the same thing; you will be told when it is decided.',
      },
    };
    const c = copy[status];
    if (!c) return;
    for (const o of owners) {
      void this.notifications.toUser(o.ownerId, {
        type: `catalog.${status}`,
        title: c.title,
        body: c.body,
        link: `/catalog/my-requests?id=${r.id}`,
      });
      if (status !== 'merged') {
        this.mail.sendGeneric(o.contactEmail, c.title, {
          audience: 'seller',
          title: c.title,
          paragraphs: [c.body || 'Open the request in Seller Hub for details.'].filter(Boolean),
          details: [
            { label: 'Request', value: r.number },
            { label: 'Type', value: TYPE_LABEL[r.type] },
          ],
          actionUrl: `${this.mail.appUrl('seller')}/catalog/my-requests?id=${r.id}`,
          actionLabel: status === 'revision_required' ? 'Update my request' : 'Open in Seller Hub',
        });
      }
    }
  }

  private async log(
    m: EntityManager,
    requestId: string,
    action: string,
    from: string | null,
    to: string | null,
    note: string | null,
    actorId: string,
    role: 'vendor' | 'admin',
  ) {
    await m.query(
      `INSERT INTO catalog_request_history ("requestId", action, "fromStatus", "toStatus", note, "actorId", "actorRole") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [requestId, action, from, to, note?.slice(0, 1000) ?? null, actorId, role],
    );
  }

  private async row(id: string, m: EntityManager = this.dataSource.manager): Promise<RequestRow> {
    const [r] = (await m.query(`SELECT * FROM catalog_requests WHERE id = $1`, [id])) as RequestRow[];
    if (!r) throw new NotFoundException('Request not found');
    return r;
  }
}

// ============================================================================================
// Brands & attributes (master data)
// ============================================================================================

@Injectable()
export class MasterDataService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly rules: CatalogRulesService,
  ) {}

  brands(q: PaginationQueryDto & { status?: string }, opts: { vendorId?: string; publicOnly?: boolean } = {}) {
    // $1 = the seller (their own brand and authorization flags), or null.
    const params: unknown[] = [opts.vendorId ?? null];
    const where = [`(b."ownerVendorId" IS NULL OR b."ownerVendorId" = $1::uuid)`];
    if (opts.publicOnly) where.push(`b.kind = 'brand'`);
    if (opts.publicOnly || opts.vendorId) where.push('b."isActive"');
    else if (q.status === 'active') where.push('b."isActive"');
    else if (q.status === 'inactive') where.push('NOT b."isActive"');
    if (q.search) {
      params.push(`%${q.search}%`);
      where.push(`b.name ILIKE $${params.length}`);
    }
    return this.dataSource
      .query(
        `SELECT b.id, b.name, b.slug, b.description, b."logoUrl", b.website, b."isActive", b."requiresAuthorization", b.kind, b."ownerVendorId", b."createdAt",
                (SELECT COUNT(*)::int FROM products p WHERE p."brandId" = b.id AND p.status = 'active') AS products,
                (SELECT COUNT(*)::int FROM products p WHERE p."brandId" = b.id) AS "allProducts",
                EXISTS (SELECT 1 FROM brand_authorizations a WHERE a."brandId" = b.id AND a."vendorId" = $1::uuid) AS authorized,
                COUNT(*) OVER()::int AS total
           FROM brands b WHERE ${where.join(' AND ')}
          ORDER BY (b.kind = 'generic') DESC, (b.kind = 'own') DESC, b.name LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
        params,
      )
      .then((rows: Record<string, unknown>[]) =>
        paginate(
          rows.map(({ total: _t, ...x }) => x),
          Number(rows[0]?.total ?? 0),
          q,
        ),
      );
  }

  async createBrand(dto: BrandDto, actor: AuthUser) {
    if (dto.logoUrl) this.storage.assertOwnUrls([dto.logoUrl]);
    const n = normalizeName(dto.name);
    const [dup] = (await this.dataSource.query(
      `SELECT name FROM brands WHERE "normalizedName" = $1 AND "ownerVendorId" IS NULL`,
      [n],
    )) as { name: string }[];
    if (dup) throw new BadRequestException(`"${dup.name}" already exists`);
    const [b] = (await this.dataSource.query(
      `INSERT INTO brands (name, slug, "normalizedName", description, "logoUrl", website, "isActive", "requiresAuthorization", "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [
        dto.name,
        slugify(dto.name),
        n,
        dto.description ?? null,
        dto.logoUrl ?? null,
        dto.website ?? null,
        dto.isActive ?? true,
        dto.requiresAuthorization ?? false,
        actor.id,
      ],
    )) as { id: string }[];
    this.audit.record({
      action: 'brand.created',
      entityType: 'brand',
      entityId: b!.id,
      metadata: { by: actor.id, name: dto.name },
    });
    return b;
  }

  /** Renaming a brand renames it on every product (display name and search). */
  async updateBrand(id: string, dto: UpdateBrandDto, actor: AuthUser) {
    if (dto.logoUrl) this.storage.assertOwnUrls([dto.logoUrl]);
    const [b] = (await this.dataSource.query(`SELECT kind FROM brands WHERE id = $1`, [id])) as { kind: string }[];
    if (!b) throw new NotFoundException('Brand not found');
    if (b.kind === 'generic' && (dto.isActive === false || dto.name))
      throw new BadRequestException('"Unbranded / Generic" is built in');
    const fields: Record<string, unknown> = { ...dto };
    if (dto.name) {
      const n = normalizeName(dto.name);
      const [dup] = (await this.dataSource.query(
        `SELECT 1 FROM brands WHERE "normalizedName" = $1 AND "ownerVendorId" IS NULL AND id <> $2`,
        [n, id],
      )) as unknown[];
      if (dup) throw new BadRequestException('Another brand already has this name');
      fields.normalizedName = n;
    }
    const entries = Object.entries(fields).filter(([, v]) => v !== undefined);
    await this.dataSource.transaction(async (m) => {
      if (entries.length) {
        await m.query(
          `UPDATE brands SET ${entries.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, "updatedAt" = now() WHERE id = $1`,
          [id, ...entries.map(([, v]) => v)],
        );
      }
      if (dto.name) await m.query(`UPDATE products SET brand = $2 WHERE "brandId" = $1`, [id, dto.name]);
    });
    this.audit.record({
      action: 'brand.updated',
      entityType: 'brand',
      entityId: id,
      metadata: { by: actor.id, ...dto },
    });
    return { id };
  }

  /**
   * Deletes a brand. Products using it (any status) must move to another brand first: pass `moveTo`
   * (an active marketplace brand, or the built-in "Unbranded / Generic"). Catalog-request history is
   * kept: open authorization requests for it are closed, and past requests keep the brand's name.
   */
  async deleteBrand(id: string, moveTo: string | undefined, actor: AuthUser) {
    const [b] = (await this.dataSource.query(`SELECT id, name, kind FROM brands WHERE id = $1`, [id])) as {
      id: string;
      name: string;
      kind: string;
    }[];
    if (!b) throw new NotFoundException('Brand not found');
    if (b.kind === 'generic') throw new BadRequestException('"Unbranded / Generic" is built in and cannot be deleted');
    if (moveTo === id) throw new BadRequestException('Choose a different brand to move the products to');
    const result = await this.dataSource.transaction(async (m) => {
      // Lock the brand so no product is saved with it while it is being deleted.
      await m.query(`SELECT id FROM brands WHERE id = $1 FOR UPDATE`, [id]);
      const [{ n }] = (await m.query(`SELECT COUNT(*)::int AS n FROM products WHERE "brandId" = $1`, [id])) as {
        n: number;
      }[];
      let moved: { id: string; name: string } | null = null;
      if (n > 0) {
        if (!moveTo)
          throw new ConflictException(
            `${n} product${n === 1 ? ' uses' : 's use'} "${b.name}". Choose a brand to move ${n === 1 ? 'it' : 'them'} to, or deactivate the brand instead.`,
          );
        const [t] = (await m.query(
          `SELECT id, name FROM brands WHERE id = $1 AND "isActive" AND "ownerVendorId" IS NULL`,
          [moveTo],
        )) as { id: string; name: string }[];
        if (!t) throw new BadRequestException('Move the products to an active marketplace brand');
        await m.query(`UPDATE products SET "brandId" = $2, brand = $3, "updatedAt" = now() WHERE "brandId" = $1`, [
          id,
          t.id,
          t.name,
        ]);
        moved = t;
      }
      const closed = (await m.query(
        `SELECT id, status AS "fromStatus" FROM catalog_requests WHERE "brandId" = $1 AND status IN ('pending', 'under_review', 'revision_required') FOR UPDATE`,
        [id],
      )) as { id: string; fromStatus: string }[];
      if (closed.length) {
        await m.query(
          `UPDATE catalog_requests SET status = 'rejected', "adminNote" = $2, "reviewedById" = $3, "reviewedAt" = now(), "updatedAt" = now() WHERE id = ANY($1)`,
          [closed.map((r) => r.id), `The brand "${b.name}" was removed from the marketplace.`, actor.id],
        );
      }
      for (const r of closed) {
        await m.query(
          `INSERT INTO catalog_request_history ("requestId", action, "fromStatus", "toStatus", note, "actorId", "actorRole") VALUES ($1, 'reject', $2, 'rejected', $3, $4, 'admin')`,
          [r.id, r.fromStatus, `Brand "${b.name}" deleted`, actor.id],
        );
      }
      // Keep request history (its name column still says which brand it was about).
      await m.query(`UPDATE catalog_requests SET "brandId" = NULL WHERE "brandId" = $1`, [id]);
      await m.query(`DELETE FROM brands WHERE id = $1`, [id]);
      return { moved: n, movedTo: moved?.name ?? null, closedRequests: closed.length };
    });
    this.audit.record({
      action: 'brand.deleted',
      entityType: 'brand',
      entityId: id,
      metadata: { by: actor.id, name: b.name, ...result },
    });
    return result;
  }

  async authorizations(brandId: string) {
    return this.dataSource.query(
      `SELECT v.id, v."storeName", a."approvedAt" FROM brand_authorizations a JOIN vendors v ON v.id = a."vendorId" WHERE a."brandId" = $1 ORDER BY v."storeName"`,
      [brandId],
    );
  }

  async revokeAuthorization(brandId: string, vendorId: string, actor: AuthUser) {
    await this.dataSource.query(`DELETE FROM brand_authorizations WHERE "brandId" = $1 AND "vendorId" = $2`, [
      brandId,
      vendorId,
    ]);
    this.audit.record({
      action: 'brand.authorization_revoked',
      entityType: 'brand',
      entityId: brandId,
      metadata: { vendorId, by: actor.id },
    });
  }

  attributes(categoryId?: string) {
    return categoryId
      ? this.rules.attributesFor(categoryId)
      : this.dataSource.query(
          `SELECT a.*, c.name AS "categoryName" FROM category_attributes a JOIN categories c ON c.id = a."categoryId" ORDER BY c.name, a.position, a.label`,
        );
  }

  async saveAttribute(id: string | null, dto: UpdateCategoryAttributeDto, actor: AuthUser) {
    if (dto.type === 'select' && (!dto.options || !dto.options.length) && !id)
      throw new BadRequestException('A list needs options');
    const entries = Object.entries(dto).filter(([, v]) => v !== undefined);
    try {
      if (id) {
        await this.dataSource.query(
          `UPDATE category_attributes SET ${entries.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')} WHERE id = $1`,
          [id, ...entries.map(([, v]) => v)],
        );
      } else {
        const [row] = (await this.dataSource.query(
          `INSERT INTO category_attributes (${entries.map(([k]) => `"${k}"`).join(', ')}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
          entries.map(([, v]) => v),
        )) as { id: string }[];
        id = row!.id;
      }
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        throw new BadRequestException('This category already has an attribute with that key');
      throw err;
    }
    this.audit.record({
      action: 'category_attribute.saved',
      entityType: 'category_attribute',
      entityId: id,
      metadata: { by: actor.id, ...dto },
    });
    return { id };
  }

  async deleteAttribute(id: string) {
    await this.dataSource.query(`DELETE FROM category_attributes WHERE id = $1`, [id]);
  }
}

// ============================================================================================
// Controllers
// ============================================================================================

const uuid = new ParseUUIDPipe();
const docInterceptor = FileInterceptor('file', {
  storage: memoryStorage(),
  limits: { fileSize: MAX_DOC_BYTES, files: 1, fields: 0 },
});

@ApiTags('brands')
@Controller()
export class PublicBrandsController {
  constructor(private readonly master: MasterDataService) {}

  @Public()
  @EdgeCache(300)
  @Get('brands/master')
  brands(@Query() q: PaginationQueryDto) {
    return this.master.brands(q, { publicOnly: true });
  }
}

@ApiTags('vendor / catalog')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/catalog')
export class VendorCatalogController {
  constructor(
    private readonly requests: CatalogRequestsService,
    private readonly master: MasterDataService,
  ) {}

  @Can('store.products')
  @Get('brands')
  brands(@CurrentVendor() vendor: VendorContext, @Query() q: PaginationQueryDto) {
    return this.master.brands({ ...q, limit: Math.max(q.limit, 100) } as PaginationQueryDto, { vendorId: vendor.id });
  }

  @Can('store.products')
  @Get('attributes/:categoryId')
  attributes(@Param('categoryId', uuid) id: string) {
    return this.master.attributes(id);
  }

  @Can('store.products')
  @Get('similar')
  similar(@Query('type') type: string, @Query('name') name: string, @Query('parentId') parentId?: string) {
    if (!['category', 'subcategory', 'brand'].includes(type)) throw new BadRequestException('Unknown type');
    return this.requests.similar(
      type as 'category',
      String(name ?? '').slice(0, 80),
      parentId && /^[0-9a-f-]{36}$/i.test(parentId) ? parentId : undefined,
    );
  }

  @Can('store.products')
  @Get('requests')
  mine(@CurrentVendor() vendor: VendorContext, @Query() q: CatalogRequestQueryDto) {
    return this.requests.mine(vendor.id, q);
  }

  @Can('store.products')
  @Get('requests/:id')
  async get(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string) {
    const r = await this.requests.get(id);
    if (r.vendorId !== vendor.id && !(r.requesters as { id: string }[]).some((x) => x.id === vendor.id))
      throw new NotFoundException('Request not found');
    return { ...r, products: (r.products as { vendorId: string }[]).filter((p) => p.vendorId === vendor.id) };
  }

  @Throttle({ default: { limit: 30, ttl: 60 * 60_000 } })
  @Can('store.products')
  @Post('requests')
  create(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Body() dto: CatalogRequestDto) {
    return this.requests.create(vendor, user, dto);
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Can('store.products')
  @Post('requests/bulk')
  bulk(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Body() dto: BulkCatalogRequestDto) {
    return this.requests.createMany(vendor, user, dto.requests);
  }

  @Can('store.products')
  @Patch('requests/:id')
  update(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: UpdateCatalogRequestDto,
  ) {
    return this.requests.update(vendor, user, id, dto);
  }

  @Can('store.products')
  @HttpCode(HttpStatus.OK)
  @Post('requests/:id/cancel')
  cancel(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.requests.cancel(vendor, user, id);
  }

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Can('store.products')
  @Post('requests/:id/documents')
  @UseInterceptors(docInterceptor)
  upload(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', uuid) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.requests.addDocument(vendor, id, file);
  }

  @Can('store.products')
  @Get('requests/:id/documents/:docId')
  document(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', uuid) id: string,
    @Param('docId', uuid) docId: string,
    @Res() res: Response,
  ) {
    return this.requests.streamDocument(id, docId, vendor.id, res);
  }
}

@ApiTags('admin / catalog')
@Roles(...STAFF_ROLES)
@Controller('admin/catalog')
export class AdminMasterCatalogController {
  constructor(
    private readonly requests: CatalogRequestsService,
    private readonly master: MasterDataService,
  ) {}

  // ----- requests -----
  @Can('products.view', 'categories.manage')
  @Get('requests')
  list(@Query() q: CatalogRequestQueryDto) {
    return this.requests.list(q);
  }

  @Can('products.view', 'categories.manage')
  @Get('requests/stats')
  stats() {
    return this.requests.stats();
  }

  @Can('products.view', 'categories.manage')
  @Get('requests/history')
  history(@Query() q: PaginationQueryDto) {
    return this.requests.history(q);
  }

  @Can('products.view', 'categories.manage')
  @Get('requests/similar')
  similar(@Query('type') type: string, @Query('name') name: string, @Query('parentId') parentId?: string) {
    if (!['category', 'subcategory', 'brand'].includes(type)) throw new BadRequestException('Unknown type');
    return this.requests.similar(
      type as 'category',
      String(name ?? '').slice(0, 80),
      parentId && /^[0-9a-f-]{36}$/i.test(parentId) ? parentId : undefined,
    );
  }

  @Can('products.view', 'categories.manage')
  @Get('requests/:id')
  get(@Param('id', uuid) id: string) {
    return this.requests.get(id);
  }

  @Can('categories.manage')
  @Patch('requests/:id')
  decide(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: CatalogDecisionDto) {
    return this.requests.decide(id, dto, user);
  }

  @Can('categories.manage', 'vendors.kyc')
  @Get('requests/:id/documents/:docId')
  document(@Param('id', uuid) id: string, @Param('docId', uuid) docId: string, @Res() res: Response) {
    return this.requests.streamDocument(id, docId, null, res);
  }

  // ----- brands -----
  @Can('products.view', 'categories.manage')
  @Get('brands')
  brands(@Query() q: PaginationQueryDto & { status?: string }, @Query('status') status?: string) {
    return this.master.brands({ ...q, status } as PaginationQueryDto & { status?: string });
  }

  @Can('categories.manage')
  @Post('brands')
  createBrand(@CurrentUser() user: AuthUser, @Body() dto: BrandDto) {
    return this.master.createBrand(dto, user);
  }

  @Can('categories.manage')
  @Patch('brands/:id')
  updateBrand(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: UpdateBrandDto) {
    return this.master.updateBrand(id, dto, user);
  }

  @Can('categories.manage')
  @Delete('brands/:id')
  deleteBrand(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Query('moveTo', new ParseUUIDPipe({ optional: true })) moveTo?: string,
  ) {
    return this.master.deleteBrand(id, moveTo, user);
  }

  @Can('products.view', 'categories.manage')
  @Get('brands/:id/authorizations')
  authorizations(@Param('id', uuid) id: string) {
    return this.master.authorizations(id);
  }

  @Can('categories.manage')
  @Delete('brands/:id/authorizations/:vendorId')
  @HttpCode(HttpStatus.NO_CONTENT)
  revoke(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Param('vendorId', uuid) vendorId: string) {
    return this.master.revokeAuthorization(id, vendorId, user);
  }

  // ----- attributes -----
  @Can('products.view', 'categories.manage')
  @Get('attributes')
  attributes(@Query('categoryId') categoryId?: string) {
    return this.master.attributes(categoryId && /^[0-9a-f-]{36}$/i.test(categoryId) ? categoryId : undefined);
  }

  @Can('categories.manage')
  @Post('attributes')
  createAttribute(@CurrentUser() user: AuthUser, @Body() dto: CategoryAttributeDto) {
    return this.master.saveAttribute(null, dto, user);
  }

  @Can('categories.manage')
  @Patch('attributes/:id')
  updateAttribute(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: UpdateCategoryAttributeDto,
  ) {
    return this.master.saveAttribute(id, dto, user);
  }

  @Can('categories.manage')
  @Delete('attributes/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  deleteAttribute(@Param('id', uuid) id: string) {
    return this.master.deleteAttribute(id);
  }
}

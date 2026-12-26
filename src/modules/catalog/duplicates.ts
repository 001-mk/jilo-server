import { Body, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { ArrayMaxSize, IsArray, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import { DataSource } from 'typeorm';
import { Can, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { trim } from '../auth/dto/auth.dto.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

// ---------- scoring (pure, unit-tested) ----------

/** Words that say nothing about which product it is. */
const STOP = new Set(['the', 'a', 'an', 'and', 'for', 'with', 'of', 'in', 'new', 'best', 'pack', 'combo', 'set', 'pcs', 'pc', 'piece', 'free', 'offer', 'original', 'genuine']);

/** Lower-case word set; units stay attached to their numbers ("500 g" → "500g") so sizes still differ. */
export function titleTokens(title: string): Set<string> {
  const t = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/(\d+(?:\.\d+)?)\s*(ml|l|ltr|g|gm|kg|mg|cm|mm|m|in|inch|gb|tb|mah|w|v)\b/g, '$1$2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ');
  return new Set(t.split(' ').filter((w) => w.length > 1 && !STOP.has(w)));
}

/** Jaccard similarity of two titles' word sets, 0–1. */
export function titleSimilarity(a: string, b: string): number {
  const x = titleTokens(a);
  const y = titleTokens(b);
  if (!x.size || !y.size) return 0;
  let shared = 0;
  for (const w of x) if (y.has(w)) shared++;
  return shared / (x.size + y.size - shared);
}

/** Numbers with units ("500ml", "64gb") must match, or they are different variants of a product line. */
export function sizesConflict(a: string, b: string): boolean {
  const sizes = (s: string) => [...titleTokens(s)].filter((w) => /^\d+(?:\.\d+)?[a-z]+$/.test(w)).sort().join(',');
  const x = sizes(a);
  const y = sizes(b);
  return Boolean(x && y && x !== y);
}

export type DuplicateReason = 'same_barcode' | 'same_seller_title' | 'similar_title';
export type DuplicateMatch = {
  id: string;
  name: string;
  slug: string;
  status: string;
  storeName: string;
  sameSeller: boolean;
  reason: DuplicateReason;
  score: number;
};

const SIMILAR = 0.72;

// ---------- service ----------

type Probe = { name: string; vendorId: string; brandId: string | null; categoryId: string | null; barcodes: string[]; excludeId?: string };
type Row = { id: string; name: string; slug: string; status: string; vendorId: string; storeName: string };

/**
 * Finds listings that may be the same product: the same barcode anywhere in the catalog (strongest),
 * the same seller listing the same title twice, or a near-identical title under the same brand and
 * category from another seller. Archived listings are ignored. Advisory only: staff decide.
 */
@Injectable()
export class DuplicateDetectionService {
  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async forProduct(productId: string): Promise<{ matches: DuplicateMatch[] }> {
    const [p] = (await this.dataSource.query(
      `SELECT p.id, p.name, p."vendorId", p."brandId", p."categoryId",
              COALESCE(array_agg(v.barcode) FILTER (WHERE v.barcode IS NOT NULL), '{}') AS barcodes
       FROM products p LEFT JOIN product_variants v ON v."productId" = p.id
       WHERE p.id = $1 GROUP BY p.id`,
      [productId],
    )) as (Omit<Probe, 'excludeId'> & { id: string })[];
    if (!p) throw new NotFoundException('Product not found');
    return { matches: await this.find({ ...p, excludeId: p.id }) };
  }

  async find(probe: Probe): Promise<DuplicateMatch[]> {
    const exclude = probe.excludeId ?? '00000000-0000-0000-0000-000000000000';
    const out = new Map<string, DuplicateMatch>();
    const add = (r: Row, reason: DuplicateReason, score: number) => {
      const prev = out.get(r.id);
      if (prev && prev.score >= score) return;
      out.set(r.id, { id: r.id, name: r.name, slug: r.slug, status: r.status, storeName: r.storeName, sameSeller: r.vendorId === probe.vendorId, reason, score: Math.round(score * 100) / 100 });
    };

    const barcodes = [...new Set(probe.barcodes.filter(Boolean))].slice(0, 50);
    if (barcodes.length) {
      const rows = (await this.dataSource.query(
        `SELECT DISTINCT p.id, p.name, p.slug, p.status, p."vendorId", s."storeName"
         FROM product_variants v JOIN products p ON p.id = v."productId" JOIN vendors s ON s.id = p."vendorId"
         WHERE v.barcode = ANY($1::text[]) AND p.id <> $2 AND p.status <> 'archived' LIMIT 20`,
        [barcodes, exclude],
      )) as Row[];
      for (const r of rows) add(r, 'same_barcode', 1);
    }

    // Candidates: this seller's own listings, plus other sellers' listings in the same brand or category.
    // A cheap prefilter (shared first significant word) keeps the scan small on large catalogs.
    const first = [...titleTokens(probe.name)].sort((a, b) => b.length - a.length)[0];
    if (first) {
      const rows = (await this.dataSource.query(
        `SELECT p.id, p.name, p.slug, p.status, p."vendorId", s."storeName"
         FROM products p JOIN vendors s ON s.id = p."vendorId"
         WHERE p.id <> $1 AND p.status <> 'archived' AND p.name ILIKE $2
           AND (p."vendorId" = $3 OR ($4::uuid IS NOT NULL AND p."brandId" = $4) OR ($5::uuid IS NOT NULL AND p."categoryId" = $5))
         ORDER BY p."updatedAt" DESC LIMIT 300`,
        [exclude, `%${first.replace(/[%_\\]/g, '\\$&')}%`, probe.vendorId, probe.brandId, probe.categoryId],
      )) as (Row & { brandId?: string })[];
      for (const r of rows) {
        if (sizesConflict(probe.name, r.name)) continue;
        const score = titleSimilarity(probe.name, r.name);
        if (r.vendorId === probe.vendorId && score >= 0.9) add(r, 'same_seller_title', score);
        else if (score >= SIMILAR) add(r, 'similar_title', score);
      }
    }
    const rank: Record<DuplicateReason, number> = { same_barcode: 3, same_seller_title: 2, similar_title: 1 };
    return [...out.values()].sort((a, b) => rank[b.reason] - rank[a.reason] || b.score - a.score).slice(0, 10);
  }
}

// ---------- API ----------

class DuplicateCheckDto {
  @ApiProperty() @trim() @IsString() @Length(3, 200) name: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() brandId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @Matches(/^\d{8,14}$/, { each: true })
  barcodes?: string[];
  @ApiPropertyOptional({ description: 'When editing, the listing itself' }) @IsOptional() @IsUUID() productId?: string;
}

@ApiTags('catalog')
@Controller()
export class DuplicatesController {
  constructor(private readonly duplicates: DuplicateDetectionService) {}

  /** Shown in the listing review drawer. */
  @Roles(...STAFF_ROLES)
  @Can('products.view')
  @Get('admin/products/:id/duplicates')
  forProduct(@Param('id', ParseUUIDPipe) id: string) {
    return this.duplicates.forProduct(id);
  }

  /** The seller form warns before a duplicate is submitted. Only the seller's own listings are named. */
  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Can('store.products')
  @Post('vendor/products/duplicate-check')
  async check(@CurrentVendor() vendor: VendorContext, @Body() dto: DuplicateCheckDto) {
    const matches = await this.duplicates.find({
      name: dto.name,
      vendorId: vendor.id,
      brandId: dto.brandId ?? null,
      categoryId: dto.categoryId ?? null,
      barcodes: dto.barcodes ?? [],
      excludeId: dto.productId,
    });
    // Other sellers' listings are reported only as a count: no competitor details leak to sellers.
    const own = matches.filter((m) => m.sameSeller);
    return { own, othersCount: matches.length - own.length };
  }
}

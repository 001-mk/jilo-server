import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min, NotEquals } from 'class-validator';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { tagStockChanges } from '../catalog/products.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

export const LOW_STOCK_AT = 5;

export class InventoryQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['all', 'low', 'out', 'healthy'] })
  @IsOptional()
  @IsIn(['all', 'low', 'out', 'healthy'])
  stock?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}
export class MovementQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsUUID() variantId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(20) reason?: string;
}
export class StockAdjustDto {
  @ApiProperty({ description: 'Units to add (positive) or remove (negative)' })
  @Type(() => Number)
  @IsInt()
  @NotEquals(0)
  @Min(-100_000)
  @Max(100_000)
  change: number;
  @ApiProperty({ enum: ['received', 'damaged', 'expired', 'lost', 'count', 'other'] })
  @IsIn(['received', 'damaged', 'expired', 'lost', 'count', 'other'])
  reason: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) note?: string;
}

/** Marketplace stock: levels per variant, every movement (logged by a DB trigger) and manual adjustments. */
@Injectable()
export class InventoryService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async list(query: InventoryQueryDto, vendorId?: string) {
    const where = [`p.status <> 'archived'`];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (vendorId ?? query.vendorId) add(`pv."vendorId" = ?`, vendorId ?? query.vendorId);
    if (query.search) add(`(p.name ILIKE ? OR pv.sku ILIKE ?)`, `%${query.search}%`);
    if (query.stock === 'out') where.push(`pv."isActive" AND pv.stock = 0`);
    if (query.stock === 'low') where.push(`pv."isActive" AND pv.stock > 0 AND pv.stock <= ${LOW_STOCK_AT}`);
    if (query.stock === 'healthy') where.push(`pv.stock > ${LOW_STOCK_AT}`);
    const sqlWhere = where.join(' AND ');
    const [{ total }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM product_variants pv JOIN products p ON p.id = pv."productId" WHERE ${sqlWhere}`,
      params,
    )) as { total: number }[];
    const items = (await this.dataSource.query(
      `SELECT pv.id AS "variantId", pv.sku, pv.title AS variant, pv.stock, pv."isActive", pv.price::bigint AS price, pv."vendorPrice"::bigint AS "vendorPrice",
              p.id AS "productId", p.name AS "productName", p.status, p.images->0->>'url' AS "imageUrl", p."deliveryType",
              v.id AS "vendorId", v."storeName",
              (SELECT COALESCE(SUM(-m.change), 0)::int FROM stock_movements m WHERE m."variantId" = pv.id AND m.reason = 'sale' AND m."createdAt" > now() - interval '30 days') AS "sold30d",
              (SELECT MAX(m."createdAt") FROM stock_movements m WHERE m."variantId" = pv.id) AS "lastMovement"
         FROM product_variants pv JOIN products p ON p.id = pv."productId" JOIN vendors v ON v.id = pv."vendorId"
        WHERE ${sqlWhere}
        ORDER BY (pv."isActive" AND pv.stock = 0) DESC, pv.stock ASC, p.name
        LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}`,
      params,
    )) as Record<string, unknown>[];
    return paginate(
      items.map((r) => ({
        ...r,
        price: Number(r.price),
        vendorPrice: Number(r.vendorPrice),
        stockValue: Number(r.vendorPrice) * Number(r.stock),
      })),
      total,
      query,
    );
  }

  async summary(vendorId?: string) {
    const [row] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE pv."isActive")::int AS variants,
              COUNT(*) FILTER (WHERE pv."isActive" AND pv.stock = 0)::int AS "outOfStock",
              COUNT(*) FILTER (WHERE pv."isActive" AND pv.stock > 0 AND pv.stock <= ${LOW_STOCK_AT})::int AS "lowStock",
              COALESCE(SUM(pv.stock) FILTER (WHERE pv."isActive"), 0)::bigint AS units,
              COALESCE(SUM(pv.stock * pv."vendorPrice") FILTER (WHERE pv."isActive"), 0)::bigint AS "stockValue"
         FROM product_variants pv JOIN products p ON p.id = pv."productId"
        WHERE p.status <> 'archived' AND ($1::uuid IS NULL OR pv."vendorId" = $1)`,
      [vendorId ?? null],
    )) as Record<string, string>[];
    return {
      variants: Number(row?.variants ?? 0),
      outOfStock: Number(row?.outOfStock ?? 0),
      lowStock: Number(row?.lowStock ?? 0),
      units: Number(row?.units ?? 0),
      stockValue: Number(row?.stockValue ?? 0),
      lowStockAt: LOW_STOCK_AT,
    };
  }

  async movements(query: MovementQueryDto, vendorId?: string) {
    const where = ['1=1'];
    const params: unknown[] = [];
    const add = (sql: string, value: unknown) => {
      params.push(value);
      where.push(sql.replace('?', `$${params.length}`));
    };
    if (vendorId ?? query.vendorId) add(`m."vendorId" = ?`, vendorId ?? query.vendorId);
    if (query.variantId) add(`m."variantId" = ?`, query.variantId);
    if (query.reason) add(`m.reason = ?`, query.reason);
    const [{ total }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM stock_movements m WHERE ${where.join(' AND ')}`,
      params,
    )) as {
      total: number;
    }[];
    const items = await this.dataSource.query(
      `SELECT m.id::text AS id, m.change, m.balance, m.reason, m.ref, m."createdAt", pv.sku, pv.title AS variant, p.name AS "productName", v."storeName",
              TRIM(CONCAT(u."firstName", ' ', u."lastName")) AS actor
         FROM stock_movements m JOIN product_variants pv ON pv.id = m."variantId" JOIN products p ON p.id = m."productId"
         JOIN vendors v ON v.id = m."vendorId" LEFT JOIN users u ON u.id = m."actorId"
        WHERE ${where.join(' AND ')} ORDER BY m."createdAt" DESC, m.id DESC
        LIMIT ${query.limit} OFFSET ${(query.page - 1) * query.limit}`,
      params,
    );
    return paginate(items as unknown[], total, query);
  }

  /** Received goods, damage, a stock count... Never below zero. */
  async adjust(variantId: string, dto: StockAdjustDto, actor: AuthUser, vendorId?: string) {
    return this.dataSource.transaction(async (manager) => {
      await tagStockChanges(manager, {
        reason: `adjust_${dto.reason}`.slice(0, 20),
        ref: dto.note ?? null,
        actorId: actor.id,
      });
      const rows = (await manager.query(
        `UPDATE product_variants SET stock = stock + $2 WHERE id = $1 AND ($3::uuid IS NULL OR "vendorId" = $3) AND stock + $2 >= 0 RETURNING stock, "productId"`,
        [variantId, dto.change, vendorId ?? null],
      )) as [{ stock: number; productId: string }[], number];
      const updated = rows[0]?.[0];
      if (!updated) {
        const [exists] = (await manager.query(
          `SELECT stock FROM product_variants WHERE id = $1 AND ($2::uuid IS NULL OR "vendorId" = $2)`,
          [variantId, vendorId ?? null],
        )) as { stock: number }[];
        if (!exists) throw new NotFoundException('Variant not found');
        throw new BadRequestException(`Only ${exists.stock} in stock: can't remove ${-dto.change}`);
      }
      this.audit.record({
        action: 'inventory.adjusted',
        entityType: 'product_variant',
        entityId: variantId,
        metadata: { ...dto, by: actor.id },
      });
      return { variantId, stock: updated.stock };
    });
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('admin / inventory')
@Roles(...STAFF_ROLES)
@Controller('admin/inventory')
export class AdminInventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @Can('inventory.view')
  @Get()
  list(@Query() q: InventoryQueryDto) {
    return this.inventory.list(q);
  }

  @Can('inventory.view')
  @Get('summary')
  summary(@Query('vendorId') vendorId?: string) {
    return this.inventory.summary(vendorId && /^[0-9a-f-]{36}$/i.test(vendorId) ? vendorId : undefined);
  }

  @Can('inventory.view')
  @Get('movements')
  movements(@Query() q: MovementQueryDto) {
    return this.inventory.movements(q);
  }

  @Can('inventory.manage')
  @Post(':variantId/adjust')
  adjust(@CurrentUser() user: AuthUser, @Param('variantId', uuid) id: string, @Body() dto: StockAdjustDto) {
    return this.inventory.adjust(id, dto, user);
  }
}

@ApiTags('vendor / inventory')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/inventory')
export class VendorInventoryController {
  constructor(private readonly inventory: InventoryService) {}

  @Can('store.products')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() q: InventoryQueryDto) {
    return this.inventory.list(q, vendor.id);
  }

  @Can('store.products')
  @Get('summary')
  summary(@CurrentVendor() vendor: VendorContext) {
    return this.inventory.summary(vendor.id);
  }

  @Can('store.products')
  @Get('movements')
  movements(@CurrentVendor() vendor: VendorContext, @Query() q: MovementQueryDto) {
    return this.inventory.movements(q, vendor.id);
  }

  @Can('store.products')
  @Post(':variantId/adjust')
  adjust(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('variantId', uuid) id: string,
    @Body() dto: StockAdjustDto,
  ) {
    return this.inventory.adjust(id, dto, user, vendor.id);
  }
}

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags, PartialType } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Length, Matches, MaxLength, ValidateIf } from 'class-validator';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { PHONE_REGEX, trim } from '../auth/dto/auth.dto.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

export class DeliveryPartnerDto {
  @ApiProperty() @trim() @IsString() @Length(2, 80) name: string;
  @ApiProperty() @trim() @Matches(PHONE_REGEX, { message: 'Enter a valid phone number' }) phone: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(40) vehicle?: string;
  @ApiPropertyOptional({ description: 'Area or pincodes covered' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(120)
  area?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
}
export class UpdateDeliveryPartnerDto extends PartialType(DeliveryPartnerDto) {}
export class AssignPartnerDto {
  @ApiProperty({ nullable: true }) @ValidateIf((_, v) => v !== null) @IsUUID() partnerId: string | null;
}
export class LocalPackagesQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['unassigned', 'active', 'delivered', 'all'] })
  @IsOptional()
  @IsIn(['unassigned', 'active', 'delivered', 'all'])
  state?: string;
}

const ACTIVE = `('pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery')`;

/**
 * Local delivery (fresh food, ice, same-day): packages whose seller delivers within their own pincodes,
 * by the seller's own riders or marketplace delivery partners. Status still moves through the normal
 * order flow (shipped = out with the rider, delivered).
 */
@Injectable()
export class DeliveryService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Marketplace partners (vendorId null) plus, for a seller, their own riders. */
  partners(vendorId?: string) {
    return this.dataSource.query(
      `SELECT dp.*, v."storeName",
              (SELECT COUNT(*)::int FROM vendor_orders vo WHERE vo."deliveryPartnerId" = dp.id AND vo.status IN ${ACTIVE}) AS "activePackages",
              (SELECT COUNT(*)::int FROM vendor_orders vo WHERE vo."deliveryPartnerId" = dp.id AND vo.status = 'delivered') AS delivered
         FROM delivery_partners dp LEFT JOIN vendors v ON v.id = dp."vendorId"
        WHERE ${vendorId ? `(dp."vendorId" IS NULL OR dp."vendorId" = $1)` : 'TRUE'}
        ORDER BY dp."isActive" DESC, dp."vendorId" NULLS FIRST, dp.name`,
      vendorId ? [vendorId] : [],
    );
  }

  async createPartner(dto: DeliveryPartnerDto, vendorId: string | null, actor: AuthUser) {
    const [row] = (await this.dataSource.query(
      `INSERT INTO delivery_partners ("vendorId", name, phone, vehicle, area, "isActive") VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [vendorId, dto.name, dto.phone, dto.vehicle ?? null, dto.area ?? null, dto.isActive ?? true],
    )) as { id: string }[];
    this.audit.record({
      action: 'delivery.partner_created',
      entityType: 'delivery_partner',
      entityId: row!.id,
      metadata: { by: actor.id },
    });
    return row;
  }

  async updatePartner(id: string, dto: UpdateDeliveryPartnerDto, vendorId: string | null) {
    const [p] = (await this.dataSource.query(`SELECT "vendorId" FROM delivery_partners WHERE id = $1`, [id])) as {
      vendorId: string | null;
    }[];
    // Sellers edit only their own riders; staff edit marketplace partners and can deactivate anyone.
    if (!p || (vendorId && p.vendorId !== vendorId)) throw new NotFoundException('Delivery partner not found');
    const fields = Object.entries(dto).filter(([, v]) => v !== undefined);
    if (!fields.length) return { id };
    await this.dataSource.query(
      `UPDATE delivery_partners SET ${fields.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, "updatedAt" = now() WHERE id = $1`,
      [id, ...fields.map(([, v]) => v)],
    );
    return { id };
  }

  async packages(q: LocalPackagesQueryDto, vendorId?: string) {
    const state =
      q.state === 'unassigned'
        ? `vo."deliveryPartnerId" IS NULL AND vo.status IN ${ACTIVE}`
        : q.state === 'delivered'
          ? `vo.status = 'delivered'`
          : q.state === 'all'
            ? 'TRUE'
            : `vo.status IN ${ACTIVE}`;
    const params: unknown[] = vendorId ? [vendorId] : [];
    const base = `FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" JOIN vendors v ON v.id = vo."vendorId"
      LEFT JOIN delivery_partners dp ON dp.id = vo."deliveryPartnerId"
      WHERE vo."deliveryMode" = 'local' AND ${state} ${vendorId ? 'AND vo."vendorId" = $1' : ''}`;
    const [{ total }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS total ${base}`, params)) as {
      total: number;
    }[];
    const rows = (await this.dataSource.query(
      `SELECT vo.id, vo."vendorOrderNumber", vo.status, vo.total::bigint AS total, vo."createdAt", vo."updatedAt", o."orderNumber", o."paymentMethod",
              o."shippingAddress" AS address, v.id AS "vendorId", v."storeName",
              dp.id AS "partnerId", dp.name AS "partnerName", dp.phone AS "partnerPhone",
              (SELECT COUNT(*)::int FROM order_items oi WHERE oi."vendorOrderId" = vo.id) AS items
         ${base} ORDER BY (vo."deliveryPartnerId" IS NULL) DESC, vo."createdAt" ASC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    )) as Record<string, unknown>[];
    return paginate(
      rows.map((r) => ({ ...r, total: Number(r.total) })),
      total,
      q,
    );
  }

  async assign(vendorOrderId: string, partnerId: string | null, actor: AuthUser, vendorId?: string) {
    const [vo] = (await this.dataSource.query(
      `SELECT vo.id, vo."vendorId", vo."vendorOrderNumber", vo.status, vo."deliveryMode", o."userId" FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE vo.id = $1`,
      [vendorOrderId],
    )) as {
      id: string;
      vendorId: string;
      vendorOrderNumber: string;
      status: string;
      deliveryMode: string;
      userId: string;
    }[];
    if (!vo || (vendorId && vo.vendorId !== vendorId)) throw new NotFoundException('Order not found');
    if (vo.deliveryMode !== 'local') throw new BadRequestException('This package goes by courier');
    if (['delivered', 'cancelled', 'returned'].includes(vo.status))
      throw new BadRequestException('This package is already closed');
    let partner: { name: string; phone: string } | undefined;
    if (partnerId) {
      [partner] = (await this.dataSource.query(
        `SELECT name, phone FROM delivery_partners WHERE id = $1 AND "isActive" AND ("vendorId" IS NULL OR "vendorId" = $2)`,
        [partnerId, vo.vendorId],
      )) as { name: string; phone: string }[];
      if (!partner) throw new BadRequestException('Choose an active delivery partner');
    }
    await this.dataSource.query(`UPDATE vendor_orders SET "deliveryPartnerId" = $2 WHERE id = $1`, [vo.id, partnerId]);
    if (partner) {
      void this.notifications.toUser(vo.userId, {
        type: 'order.delivery_partner',
        title: `${partner.name} will deliver ${vo.vendorOrderNumber}`,
        body: `You can reach them on ${partner.phone}.`,
        link: '/my-profile/my-order',
      });
    }
    this.audit.record({
      action: 'delivery.assigned',
      entityType: 'vendor_order',
      entityId: vo.id,
      metadata: { partnerId, by: actor.id },
    });
    return { id: vo.id, partnerId };
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('admin / delivery')
@Roles(...STAFF_ROLES)
@Controller('admin/delivery')
export class AdminDeliveryController {
  constructor(private readonly delivery: DeliveryService) {}

  @Can('delivery.manage', 'orders.view')
  @Get('partners')
  partners() {
    return this.delivery.partners();
  }

  @Can('delivery.manage')
  @Post('partners')
  create(@CurrentUser() user: AuthUser, @Body() dto: DeliveryPartnerDto) {
    return this.delivery.createPartner(dto, null, user);
  }

  @Can('delivery.manage')
  @Patch('partners/:id')
  update(@Param('id', uuid) id: string, @Body() dto: UpdateDeliveryPartnerDto) {
    return this.delivery.updatePartner(id, dto, null);
  }

  @Can('delivery.manage', 'orders.view')
  @Get('packages')
  packages(@Query() q: LocalPackagesQueryDto) {
    return this.delivery.packages(q);
  }

  @Can('delivery.manage')
  @Patch('packages/:id/partner')
  assign(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: AssignPartnerDto) {
    return this.delivery.assign(id, dto.partnerId, user);
  }
}

@ApiTags('vendor / delivery')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/delivery')
export class VendorDeliveryController {
  constructor(private readonly delivery: DeliveryService) {}

  @Can('store.orders')
  @Get('partners')
  partners(@CurrentVendor() vendor: VendorContext) {
    return this.delivery.partners(vendor.id);
  }

  @Can('store.orders')
  @Post('partners')
  create(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Body() dto: DeliveryPartnerDto) {
    return this.delivery.createPartner(dto, vendor.id, user);
  }

  @Can('store.orders')
  @Patch('partners/:id')
  update(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Body() dto: UpdateDeliveryPartnerDto) {
    return this.delivery.updatePartner(id, dto, vendor.id);
  }

  @Can('store.orders')
  @Get('packages')
  packages(@CurrentVendor() vendor: VendorContext, @Query() q: LocalPackagesQueryDto) {
    return this.delivery.packages(q, vendor.id);
  }

  @Can('store.orders')
  @Patch('packages/:id/partner')
  assign(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: AssignPartnerDto,
  ) {
    return this.delivery.assign(id, dto.partnerId, user, vendor.id);
  }
}

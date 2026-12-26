import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { plainToInstance, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  validate,
  ValidateNested,
} from 'class-validator';
import type { Request, Response } from 'express';
import { memoryStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES, VendorStatus } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AccessService } from '../access/access.service.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { CatalogRulesService } from '../catalog/master-catalog.js';
import { CommissionService } from '../catalog/commission.service.js';
import { LedgerService } from '../finance/ledger.service.js';
import { MailService } from '../mail/mail.service.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { detectImage, StorageService } from '../uploads/storage.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { VendorAddressDto } from '../vendors/vendor.dto.js';
import { VendorsService } from '../vendors/vendors.service.js';

/**
 * Seller → marketplace requests that don't fit the catalog request flow: anything a seller can't
 * change on their own (legal name, pickup address, GSTIN, a GST rate or attribute value that isn't set
 * up, a wrong category, commission, early payouts, settlement disputes, suspension appeals, closing
 * the store). Every request has a number, a history, optional documents and a staff decision. Approving
 * the self-contained types applies the change; the rest are decided by hand with a note.
 */

export const VENDOR_REQUEST_TYPES = [
  'profile_change',
  'tax_rate',
  'attribute_value',
  'unit',
  'category_correction',
  'commission_revision',
  'early_payout',
  'settlement_dispute',
  'suspension_appeal',
  'account_closure',
  'other',
] as const;
export type VendorRequestType = (typeof VENDOR_REQUEST_TYPES)[number];

export const REQUEST_GROUPS: Record<VendorRequestType, 'account' | 'catalog' | 'finance' | 'other'> = {
  profile_change: 'account',
  suspension_appeal: 'account',
  account_closure: 'account',
  tax_rate: 'catalog',
  attribute_value: 'catalog',
  unit: 'catalog',
  category_correction: 'catalog',
  commission_revision: 'finance',
  early_payout: 'finance',
  settlement_dispute: 'finance',
  other: 'other',
};

const OPEN = ['pending', 'under_review', 'needs_info'] as const;
const STATUSES = [...OPEN, 'approved', 'rejected', 'cancelled'] as const;
/** At most one open request of these types at a time. */
const SINGLE_OPEN: VendorRequestType[] = ['profile_change', 'suspension_appeal', 'account_closure', 'early_payout'];
const MAX_DOC_BYTES = 8 * 1024 * 1024;

// ---------- payloads ----------

class ProfileChangePayload {
  @IsOptional() @trim() @IsString() @Length(3, 120) storeName?: string;
  @IsOptional() @ValidateNested() @Type(() => VendorAddressDto) address?: VendorAddressDto;
  @IsOptional()
  @trim()
  @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, { message: 'gstin is not a valid GSTIN' })
  gstin?: string;
  @IsOptional() @trim() @IsString() @MaxLength(60) courierPickupLocation?: string;
}
class TaxRatePayload {
  @IsNumber({ maxDecimalPlaces: 3 }) @Min(0) @Max(100) rate: number;
  @IsOptional() @trim() @Matches(/^\d{4,8}$/, { message: 'hsn must be 4-8 digits' }) hsn?: string;
}
class AttributeValuePayload {
  @IsUUID() categoryId: string;
  @trim() @IsString() @Length(1, 40) attributeKey: string;
  @trim() @IsString() @Length(1, 60) value: string;
}
class UnitPayload {
  @trim() @IsString() @Length(1, 20) unit: string;
}
class CategoryCorrectionPayload {
  @IsUUID() categoryId: string;
}
class CommissionPayload {
  @IsOptional() @IsNumber({ maxDecimalPlaces: 2 }) @Min(0) @Max(100) requestedRate?: number;
}
class EarlyPayoutPayload {
  @IsOptional() @IsInt() @Min(100) amount?: number;
}
class SettlementDisputePayload {
  @IsOptional() @IsUUID() vendorOrderId?: string;
  @IsOptional() @IsUUID() payoutId?: string;
  @IsOptional() @IsInt() @Min(0) amount?: number;
}
const PAYLOADS: Partial<Record<VendorRequestType, new () => object>> = {
  profile_change: ProfileChangePayload,
  tax_rate: TaxRatePayload,
  attribute_value: AttributeValuePayload,
  unit: UnitPayload,
  category_correction: CategoryCorrectionPayload,
  commission_revision: CommissionPayload,
  early_payout: EarlyPayoutPayload,
  settlement_dispute: SettlementDisputePayload,
};

// ---------- DTOs ----------

export class VendorRequestDto {
  @ApiProperty({ enum: VENDOR_REQUEST_TYPES }) @IsIn(VENDOR_REQUEST_TYPES) type: VendorRequestType;
  @ApiProperty() @trim() @IsString() @Length(3, 160) subject: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(4000) details?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() productId?: string;
  @ApiPropertyOptional({ description: 'Type-specific fields' }) @IsOptional() @IsObject() payload?: Record<
    string,
    unknown
  >;
}

export class VendorRequestReplyDto {
  @ApiProperty() @trim() @IsString() @Length(1, 1000) note: string;
}

const DECISIONS = ['review', 'needs_info', 'approve', 'reject'] as const;
export class VendorRequestDecisionDto {
  @ApiProperty({ enum: DECISIONS }) @IsIn(DECISIONS) action: (typeof DECISIONS)[number];
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(1000) note?: string;
  @ApiPropertyOptional({ description: 'commission_revision: the rate to apply on approval' })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  commissionRate?: number;
}

export class VendorRequestQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: VENDOR_REQUEST_TYPES }) @IsOptional() @IsIn(VENDOR_REQUEST_TYPES) type?: string;
  @ApiPropertyOptional({ enum: ['account', 'catalog', 'finance', 'other'] })
  @IsOptional()
  @IsIn(['account', 'catalog', 'finance', 'other'])
  group?: string;
  @ApiPropertyOptional({ enum: [...STATUSES, 'open', 'closed'] })
  @IsOptional()
  @IsIn([...STATUSES, 'open', 'closed'])
  status?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}

interface RequestRow {
  id: string;
  number: string;
  vendorId: string;
  type: VendorRequestType;
  status: (typeof STATUSES)[number];
  subject: string;
  details: string;
  payload: Record<string, unknown>;
  productId: string | null;
  createdById: string;
}

// ============================================================================================

@Injectable()
export class VendorRequestsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly mail: MailService,
    private readonly rules: CatalogRulesService,
    private readonly commission: CommissionService,
    private readonly ledger: LedgerService,
    private readonly vendors: VendorsService,
  ) {}

  private async row(id: string): Promise<RequestRow> {
    const [r] = (await this.dataSource.query(`SELECT * FROM vendor_requests WHERE id = $1`, [id])) as RequestRow[];
    if (!r) throw new NotFoundException('Request not found');
    return r;
  }

  private history(requestId: string, action: string, note: string | null, actor: AuthUser | null) {
    return this.dataSource.query(
      `INSERT INTO vendor_request_history ("requestId", action, note, "actorId", "actorRole") VALUES ($1, $2, $3, $4, $5)`,
      [
        requestId,
        action,
        note,
        actor?.id ?? null,
        actor ? (actor.role === Role.VENDOR ? 'seller' : 'staff') : 'system',
      ],
    );
  }

  private async cleanPayload(type: VendorRequestType, raw: Record<string, unknown> | undefined) {
    const cls = PAYLOADS[type];
    if (!cls) return {};
    const obj = plainToInstance(cls, raw ?? {});
    const errors = await validate(obj, { whitelist: true, forbidNonWhitelisted: true });
    if (errors.length) {
      const msgs = errors.flatMap((e) =>
        e.constraints
          ? Object.values(e.constraints)
          : (e.children ?? []).flatMap((c) => Object.values(c.constraints ?? {})),
      );
      throw new BadRequestException(msgs.length ? msgs : 'Check the request details');
    }
    return JSON.parse(JSON.stringify(obj)) as Record<string, unknown>;
  }

  // ---------- seller ----------

  async create(vendorId: string, status: VendorStatus, actor: AuthUser, dto: VendorRequestDto) {
    const live = status === VendorStatus.APPROVED;
    if (dto.type === 'suspension_appeal' && status !== VendorStatus.SUSPENDED)
      throw new BadRequestException('Only a suspended store can appeal');
    if (!live && dto.type !== 'suspension_appeal' && dto.type !== 'other')
      throw new ForbiddenException('Your store is not active');
    const payload = await this.cleanPayload(dto.type, dto.payload);

    if (dto.type === 'profile_change' && !Object.keys(payload).length)
      throw new BadRequestException('Enter at least one detail to change');
    if (dto.type === 'tax_rate') {
      const rate = payload.rate as number;
      if ((await this.rules.allowedTaxRates()).some((r) => Math.abs(r - rate) < 0.001))
        throw new BadRequestException(`GST ${rate}% is already available: choose it on the product`);
    }
    if (dto.type === 'attribute_value') {
      const [a] = (await this.dataSource.query(
        `SELECT type, options FROM category_attributes WHERE "categoryId" = $1 AND key = $2`,
        [payload.categoryId, payload.attributeKey],
      )) as { type: string; options: string[] }[];
      if (!a) throw new BadRequestException('That attribute is not set up for the category');
      if (a.type !== 'select') throw new BadRequestException('Type any value for this attribute: it is free text');
      if (a.options.some((o) => o.toLowerCase() === String(payload.value).toLowerCase()))
        throw new BadRequestException('That value is already in the list');
    }
    if (dto.type === 'category_correction') {
      if (!dto.productId) throw new BadRequestException('Choose the product to move');
      const [c] = (await this.dataSource.query(`SELECT "isActive" FROM categories WHERE id = $1`, [
        payload.categoryId,
      ])) as { isActive: boolean }[];
      if (!c?.isActive) throw new BadRequestException('Choose an active category');
    }
    if (dto.productId) {
      const [p] = (await this.dataSource.query(`SELECT "vendorId", "categoryId" FROM products WHERE id = $1`, [
        dto.productId,
      ])) as { vendorId: string; categoryId: string | null }[];
      if (p?.vendorId !== vendorId) throw new BadRequestException('Product not found');
      if (dto.type === 'category_correction' && p.categoryId === payload.categoryId)
        throw new BadRequestException('The product is already in that category');
    }
    if (dto.type === 'settlement_dispute' && payload.vendorOrderId) {
      const [vo] = (await this.dataSource.query(`SELECT "vendorId" FROM vendor_orders WHERE id = $1`, [
        payload.vendorOrderId,
      ])) as { vendorId: string }[];
      if (vo?.vendorId !== vendorId) throw new BadRequestException('Order not found');
    }
    if (dto.type === 'account_closure') payload.blockers = await this.closureBlockers(vendorId);
    if (SINGLE_OPEN.includes(dto.type)) {
      const [open] = (await this.dataSource.query(
        `SELECT number FROM vendor_requests WHERE "vendorId" = $1 AND type = $2 AND status = ANY($3)`,
        [vendorId, dto.type, OPEN],
      )) as { number: string }[];
      if (open) throw new BadRequestException(`You already have an open request (${open.number}) of this type`);
    }

    const number = `VR-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${randomUUID().slice(0, 5).toUpperCase()}`;
    const [r] = (await this.dataSource.query(
      `INSERT INTO vendor_requests (number, "vendorId", type, subject, details, payload, "productId", "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [number, vendorId, dto.type, dto.subject, dto.details ?? '', payload, dto.productId ?? null, actor.id],
    )) as { id: string }[];
    await this.history(r.id, 'submitted', null, actor);
    void this.notifications.toStaff({
      type: 'vendor_request.new',
      title: `New seller request ${number}`,
      body: `${labelOf(dto.type)}: ${dto.subject}`,
      link: `/request-center/requests?id=${r.id}`,
    });
    this.audit.record({
      action: 'vendor_request.created',
      actorId: actor.id,
      entityType: 'vendor_request',
      entityId: r.id,
      metadata: { type: dto.type, number },
    });
    return this.get(r.id, vendorId);
  }

  /** Why the store can't close yet (empty = can close). */
  async closureBlockers(vendorId: string): Promise<string[]> {
    const out: string[] = [];
    const [o] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM vendor_orders WHERE "vendorId" = $1 AND status IN ('awaiting_payment', 'pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery')`,
      [vendorId],
    )) as { n: number }[];
    if (o.n) out.push(`${o.n} open order${o.n === 1 ? '' : 's'}`);
    const [ret] = (await this.dataSource
      .query(
        `SELECT COUNT(*)::int AS n FROM return_requests rr JOIN vendor_orders vo ON vo.id = rr."vendorOrderId"
        WHERE vo."vendorId" = $1 AND rr.status IN ('requested', 'approved')`,
        [vendorId],
      )
      .catch(() => [{ n: 0 }])) as { n: number }[];
    if (ret.n) out.push(`${ret.n} open return${ret.n === 1 ? '' : 's'}`);
    const bal = await this.ledger.balance(vendorId);
    if (bal.total !== 0) out.push(`balance of ₹${(bal.total / 100).toFixed(2)} still to settle`);
    return out;
  }

  async mine(vendorId: string, q: VendorRequestQueryDto) {
    const [page, [counts]] = await Promise.all([
      this.list(q, vendorId),
      this.dataSource.query(
        `SELECT COUNT(*) FILTER (WHERE status = ANY($2))::int AS open, COUNT(*) FILTER (WHERE status = 'needs_info')::int AS "needsInfo",
                COUNT(*) FILTER (WHERE status = 'approved')::int AS approved, COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected, COUNT(*)::int AS "all"
           FROM vendor_requests WHERE "vendorId" = $1`,
        [vendorId, OPEN],
      ) as Promise<Record<string, number>[]>,
    ]);
    return { ...page, counts };
  }

  async reply(vendorId: string, actor: AuthUser, id: string, note: string) {
    const r = await this.row(id);
    if (r.vendorId !== vendorId) throw new NotFoundException('Request not found');
    if (!(OPEN as readonly string[]).includes(r.status)) throw new BadRequestException('This request is closed');
    if (r.status === 'needs_info') {
      await this.dataSource.query(`UPDATE vendor_requests SET status = 'pending', "updatedAt" = now() WHERE id = $1`, [
        id,
      ]);
    }
    await this.history(id, 'seller_reply', note, actor);
    void this.notifications.toStaff({
      type: 'vendor_request.reply',
      title: `Seller replied on ${r.number}`,
      body: note.slice(0, 140),
      link: `/request-center/requests?id=${id}`,
    });
    return this.get(id, vendorId);
  }

  async cancel(vendorId: string, actor: AuthUser, id: string) {
    const r = await this.row(id);
    if (r.vendorId !== vendorId) throw new NotFoundException('Request not found');
    if (!(OPEN as readonly string[]).includes(r.status)) throw new BadRequestException('This request is closed');
    await this.dataSource.query(`UPDATE vendor_requests SET status = 'cancelled', "updatedAt" = now() WHERE id = $1`, [
      id,
    ]);
    await this.history(id, 'cancelled', null, actor);
    return this.get(id, vendorId);
  }

  async addDocument(vendorId: string, id: string, file: Express.Multer.File | undefined) {
    const r = await this.row(id);
    if (r.vendorId !== vendorId) throw new NotFoundException('Request not found');
    if (!(OPEN as readonly string[]).includes(r.status)) throw new BadRequestException('This request is closed');
    if (!this.storage.enabled) throw new BadRequestException('File storage is not configured');
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file');
    if (file.size > MAX_DOC_BYTES) throw new BadRequestException('The file must be at most 8 MB');
    const isPdf = file.buffer.subarray(0, 5).toString('latin1') === '%PDF-';
    const img = isPdf ? null : detectImage(file.buffer);
    if (!isPdf && !img) throw new BadRequestException('Upload a PDF, JPEG, PNG or WebP file');
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM vendor_request_documents WHERE "requestId" = $1`,
      [id],
    )) as { n: number }[];
    if (n >= 5) throw new BadRequestException('At most 5 documents per request');
    const ext = isPdf ? 'pdf' : img!.ext;
    const mime = isPdf ? 'application/pdf' : img!.mime;
    const key = `private/vendor-requests/${id}/${randomUUID()}.${ext}`;
    await this.storage.putPrivate(key, file.buffer, mime);
    await this.dataSource.query(
      `INSERT INTO vendor_request_documents ("requestId", "fileKey", "fileName", "contentType", size) VALUES ($1, $2, $3, $4, $5)`,
      [id, key, (file.originalname || `document.${ext}`).replace(/[^\w.\- ]+/g, '_').slice(0, 200), mime, file.size],
    );
    return this.get(id, vendorId);
  }

  async streamDocument(requestId: string, docId: string, vendorId: string | null, res: Response) {
    const [d] = (await this.dataSource.query(
      `SELECT d.*, r."vendorId" FROM vendor_request_documents d JOIN vendor_requests r ON r.id = d."requestId" WHERE d.id = $1 AND d."requestId" = $2`,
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

  // ---------- shared ----------

  async list(q: VendorRequestQueryDto, vendorId?: string) {
    const where = ['1=1'];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (vendorId) add(`r."vendorId" = ?`, vendorId);
    else if (q.vendorId) add(`r."vendorId" = ?`, q.vendorId);
    if (q.type) add(`r.type = ?`, q.type);
    if (q.group)
      add(
        `r.type = ANY(?)`,
        VENDOR_REQUEST_TYPES.filter((t) => REQUEST_GROUPS[t] === q.group),
      );
    if (q.status === 'open') add(`r.status = ANY(?)`, OPEN);
    else if (q.status === 'closed') add(`NOT (r.status = ANY(?))`, OPEN);
    else if (q.status) add(`r.status = ?`, q.status);
    if (q.search) add(`(r.subject ILIKE ? OR r.number ILIKE ? OR v."storeName" ILIKE ?)`, `%${q.search}%`);
    const base = `FROM vendor_requests r JOIN vendors v ON v.id = r."vendorId" WHERE ${where.join(' AND ')}`;
    const [{ total }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS total ${base}`, params)) as {
      total: number;
    }[];
    const items = (await this.dataSource.query(
      `SELECT r.id, r.number, r.type, r.status, r.subject, r."createdAt", r."updatedAt", r."reviewedAt", r."adminNote",
              r."vendorId", v."storeName", v.status AS "vendorStatus"
         ${base} ORDER BY (r.status = ANY('{pending,under_review,needs_info}')) DESC, r."createdAt" ${vendorId ? 'DESC' : 'ASC'}
        LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    )) as { type: VendorRequestType }[];
    return paginate(
      items.map((i) => ({ ...i, group: REQUEST_GROUPS[i.type] })),
      total,
      q,
    );
  }

  async get(id: string, vendorId?: string) {
    const [r] = (await this.dataSource.query(
      `SELECT r.*, v."storeName", v.status AS "vendorStatus", v."statusReason" AS "vendorStatusReason",
              p.name AS "productName", c.name AS "productCategory"
         FROM vendor_requests r JOIN vendors v ON v.id = r."vendorId"
         LEFT JOIN products p ON p.id = r."productId" LEFT JOIN categories c ON c.id = p."categoryId"
        WHERE r.id = $1`,
      [id],
    )) as (RequestRow & Record<string, unknown>)[];
    if (!r || (vendorId && r.vendorId !== vendorId)) throw new NotFoundException('Request not found');
    const [history, documents] = await Promise.all([
      this.dataSource.query(
        `SELECT h.id, h.action, h.note, h."actorRole", h."createdAt", ${vendorId ? 'NULL' : 'u.email'} AS "actorEmail"
           FROM vendor_request_history h LEFT JOIN users u ON u.id = h."actorId" WHERE h."requestId" = $1 ORDER BY h.id`,
        [id],
      ),
      this.dataSource.query(
        `SELECT id, "fileName", "contentType", size, "createdAt" FROM vendor_request_documents WHERE "requestId" = $1 ORDER BY "createdAt"`,
        [id],
      ),
    ]);
    const extra: Record<string, unknown> = {};
    if (r.type === 'category_correction' && r.payload.categoryId) {
      const [c] = (await this.dataSource.query(`SELECT name FROM categories WHERE id = $1`, [
        r.payload.categoryId,
      ])) as {
        name: string;
      }[];
      extra.targetCategory = c?.name ?? null;
    }
    if (!vendorId && r.type === 'profile_change') {
      const [v] = (await this.dataSource.query(
        `SELECT "storeName", address, gstin, "courierPickupLocation" FROM vendors WHERE id = $1`,
        [r.vendorId],
      )) as Record<string, unknown>[];
      extra.current = v;
    }
    if (!vendorId && (r.type === 'account_closure' || r.type === 'early_payout'))
      extra.balance = await this.ledger.balance(r.vendorId);
    if (!vendorId && r.type === 'account_closure') extra.blockers = await this.closureBlockers(r.vendorId);
    return { ...r, ...extra, group: REQUEST_GROUPS[r.type], history, documents };
  }

  // ---------- staff ----------

  async decide(actor: AuthUser, id: string, dto: VendorRequestDecisionDto, req: Request) {
    const r = await this.row(id);
    if (!(OPEN as readonly string[]).includes(r.status))
      throw new BadRequestException('This request is already closed');
    if ((dto.action === 'reject' || dto.action === 'needs_info') && !dto.note?.trim())
      throw new BadRequestException(
        dto.action === 'reject' ? 'Give the seller a reason' : 'Say what you need from the seller',
      );

    if (dto.action === 'review' || dto.action === 'needs_info') {
      const status = dto.action === 'review' ? 'under_review' : 'needs_info';
      await this.dataSource.query(
        `UPDATE vendor_requests SET status = $2, "adminNote" = COALESCE($3, "adminNote"), "updatedAt" = now() WHERE id = $1`,
        [id, status, dto.note ?? null],
      );
      await this.history(id, status, dto.note ?? null, actor);
      if (dto.action === 'needs_info') this.tellSeller(r, 'needs more information', dto.note!);
      return this.get(id);
    }

    if (dto.action === 'reject') {
      await this.close(r, 'rejected', actor, dto.note!, null);
      this.tellSeller(r, 'was not approved', dto.note!);
      this.audit.record({
        action: 'vendor_request.rejected',
        entityType: 'vendor_request',
        entityId: id,
        metadata: { type: r.type },
        req,
      });
      return this.get(id);
    }

    const resolution = await this.apply(r, actor, dto, req);
    await this.close(r, 'approved', actor, dto.note ?? null, resolution);
    this.tellSeller(r, 'was approved', dto.note || describe(r.type, resolution));
    this.audit.record({
      action: 'vendor_request.approved',
      entityType: 'vendor_request',
      entityId: id,
      metadata: { type: r.type, resolution },
      req,
    });
    return this.get(id);
  }

  private async close(
    r: RequestRow,
    status: 'approved' | 'rejected',
    actor: AuthUser,
    note: string | null,
    resolution: unknown,
  ) {
    const done = (await this.dataSource.query(
      `UPDATE vendor_requests SET status = $2, "adminNote" = COALESCE($3, "adminNote"), resolution = $4,
              "reviewedById" = $5, "reviewedAt" = now(), "updatedAt" = now()
        WHERE id = $1 AND status = ANY($6) RETURNING id`,
      [r.id, status, note, resolution === null ? null : JSON.stringify(resolution), actor.id, OPEN],
    )) as [unknown[], number];
    if (!done[0]?.length) throw new BadRequestException('This request was just closed by someone else');
    await this.history(r.id, status, note, actor);
  }

  /** Carries out an approved request. Returns what was done (stored as the resolution). */
  private async apply(r: RequestRow, actor: AuthUser, dto: VendorRequestDecisionDto, req: Request) {
    const p = r.payload;
    switch (r.type) {
      case 'profile_change': {
        const set: Record<string, unknown> = {};
        if (p.storeName) set.storeName = p.storeName;
        if (p.address) set.address = p.address;
        if (p.gstin) set.gstin = p.gstin;
        if (p.courierPickupLocation !== undefined) set.courierPickupLocation = p.courierPickupLocation || null;
        if (set.storeName) {
          const [taken] = (await this.dataSource.query(
            `SELECT 1 FROM vendors WHERE LOWER("storeName") = LOWER($1) AND id <> $2`,
            [set.storeName, r.vendorId],
          )) as unknown[];
          if (taken) throw new BadRequestException('Another store already uses that name');
        }
        const cols = Object.keys(set);
        await this.dataSource.query(
          `UPDATE vendors SET ${cols.map((c, i) => `"${c}" = $${i + 2}`).join(', ')}, "updatedAt" = now() WHERE id = $1`,
          [r.vendorId, ...cols.map((c) => (c === 'address' ? JSON.stringify(set[c]) : set[c]))],
        );
        return { applied: set };
      }
      case 'tax_rate': {
        const rates = [...new Set([...(await this.rules.allowedTaxRates()), p.rate as number])].sort((a, b) => a - b);
        await this.dataSource.query(
          `INSERT INTO site_settings (key, value, "updatedById", "updatedAt") VALUES ('taxRates', $1, $2, now())
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedById" = EXCLUDED."updatedById", "updatedAt" = now()`,
          [JSON.stringify({ rates }), actor.id],
        );
        return { rates };
      }
      case 'attribute_value': {
        await this.dataSource.query(
          `UPDATE category_attributes SET options = array_append(options, $3)
            WHERE "categoryId" = $1 AND key = $2 AND NOT (LOWER($3) = ANY(SELECT LOWER(o) FROM unnest(options) o))`,
          [p.categoryId, p.attributeKey, p.value],
        );
        return { added: p.value };
      }
      case 'category_correction': {
        if (!r.productId) throw new BadRequestException('The product no longer exists');
        const [c] = (await this.dataSource.query(`SELECT "isActive" FROM categories WHERE id = $1`, [
          p.categoryId,
        ])) as {
          isActive: boolean;
        }[];
        if (!c?.isActive) throw new BadRequestException('The target category is no longer active');
        const [before] = (await this.dataSource.query(`SELECT "categoryId" FROM products WHERE id = $1`, [
          r.productId,
        ])) as {
          categoryId: string | null;
        }[];
        await this.dataSource.query(`UPDATE products SET "categoryId" = $2, "updatedAt" = now() WHERE id = $1`, [
          r.productId,
          p.categoryId,
        ]);
        // Commission and the customer price follow the category.
        const repriced = await this.commission.reprice([r.productId]);
        return { from: before?.categoryId ?? null, to: p.categoryId, repriced };
      }
      case 'commission_revision': {
        if (dto.commissionRate === undefined) return { note: 'No change to the rate' };
        await this.vendors.setCommission(r.vendorId, dto.commissionRate, req);
        return { commissionRate: dto.commissionRate };
      }
      case 'suspension_appeal': {
        const [v] = (await this.dataSource.query(`SELECT status FROM vendors WHERE id = $1`, [r.vendorId])) as {
          status: VendorStatus;
        }[];
        if (v?.status !== VendorStatus.SUSPENDED) return { note: 'The store was already active' };
        await this.vendors.approve(actor, r.vendorId, req);
        return { reinstated: true };
      }
      case 'account_closure': {
        const blockers = await this.closureBlockers(r.vendorId);
        if (blockers.length) throw new BadRequestException(`The store can't close yet: ${blockers.join(', ')}`);
        await this.dataSource.query(
          `UPDATE products SET status = 'archived', "updatedAt" = now() WHERE "vendorId" = $1 AND status <> 'archived'`,
          [r.vendorId],
        );
        await this.vendors.suspend(r.vendorId, 'Store closed at the seller’s request', req);
        return { closed: true };
      }
      default:
        // unit, early_payout, settlement_dispute, other: handled by staff outside this screen.
        return { manual: true };
    }
  }

  private tellSeller(r: RequestRow, what: string, note: string) {
    void this.notifications.toVendor(r.vendorId, {
      type: 'vendor_request.update',
      title: `Request ${r.number} ${what}`,
      body: note.slice(0, 200),
      link: `/requests?id=${r.id}`,
    });
    void this.dataSource
      .query(`SELECT u.email FROM vendors v JOIN users u ON u.id = v."ownerId" WHERE v.id = $1`, [r.vendorId])
      .then((rows: { email: string }[]) => {
        if (!rows[0]) return;
        this.mail.sendGeneric(rows[0].email, `Request ${r.number} ${what}`, {
          audience: 'seller',
          title: `Your request ${what}`,
          preheader: r.subject,
          paragraphs: [`${labelOf(r.type)} request ${r.number}: “${r.subject}”.`, note],
          actionUrl: `${this.mail.appUrl('seller')}/requests?id=${r.id}`,
          actionLabel: 'Open the request',
        });
      })
      .catch(() => undefined);
  }

  /** Open counts per group for the Request center. */
  async counts() {
    const rows = (await this.dataSource.query(
      `SELECT type, status, COUNT(*)::int AS n FROM vendor_requests WHERE status = ANY($1) GROUP BY type, status`,
      [OPEN],
    )) as { type: VendorRequestType; status: string; n: number }[];
    const out = { account: 0, catalog: 0, finance: 0, other: 0, needsInfo: 0 };
    for (const r of rows) {
      if (r.status === 'needs_info') out.needsInfo += r.n;
      else out[REQUEST_GROUPS[r.type]] += r.n;
    }
    return out;
  }
}

export const labelOf = (t: VendorRequestType) =>
  ({
    profile_change: 'Profile change',
    tax_rate: 'GST rate',
    attribute_value: 'Attribute value',
    unit: 'Unit of measure',
    category_correction: 'Category correction',
    commission_revision: 'Commission revision',
    early_payout: 'Early payout',
    settlement_dispute: 'Settlement dispute',
    suspension_appeal: 'Suspension appeal',
    account_closure: 'Account closure',
    other: 'Other',
  })[t];

function describe(type: VendorRequestType, resolution: unknown): string {
  const r = (resolution ?? {}) as Record<string, unknown>;
  switch (type) {
    case 'profile_change':
      return 'Your store details are updated.';
    case 'tax_rate':
      return 'The GST rate is now available on your products.';
    case 'attribute_value':
      return `“${String(r.added)}” is now in the list.`;
    case 'category_correction':
      return 'The product has moved to the new category. Commission and price follow the new category.';
    case 'suspension_appeal':
      return 'Your store is active again.';
    case 'account_closure':
      return 'Your store is closed and your listings are hidden.';
    default:
      return 'The marketplace team has handled your request.';
  }
}

// ============================================================================================

const uuid = new ParseUUIDPipe({ version: '4' });
const docInterceptor = FileInterceptor('file', {
  storage: memoryStorage(),
  limits: { fileSize: MAX_DOC_BYTES, files: 1, fields: 0 },
});

/** Any seller account, including a suspended store (it can appeal and see its requests). */
@ApiTags('vendor / requests')
@Roles(Role.VENDOR)
@Controller('vendor/requests')
export class VendorRequestsController {
  constructor(
    private readonly requests: VendorRequestsService,
    private readonly access: AccessService,
    @InjectDataSource() private readonly dataSource: DataSource,
  ) {}

  /** The caller's store. Team members need store.support (the owner always has it). */
  private async store(user: AuthUser) {
    const s = await this.access.storeAccess(user.id);
    if (!s) throw new ForbiddenException('No store');
    if (!s.permissions.includes('store.support')) throw new ForbiddenException('Your store role does not allow this');
    const [v] = (await this.dataSource.query(`SELECT status FROM vendors WHERE id = $1`, [s.vendorId])) as {
      status: VendorStatus;
    }[];
    if (!v || (v.status !== VendorStatus.APPROVED && !s.isOwner))
      throw new ForbiddenException('Your store is not active');
    return { id: s.vendorId, status: v.status };
  }

  @Get()
  async mine(@CurrentUser() user: AuthUser, @Query() q: VendorRequestQueryDto) {
    return this.requests.mine((await this.store(user)).id, q);
  }

  /** Store status for Seller Hub (works while suspended, so the seller is told why and can appeal). */
  @Get('store-status')
  async storeStatus(@CurrentUser() user: AuthUser) {
    const s = await this.access.storeAccess(user.id);
    if (!s) throw new ForbiddenException('No store');
    const [v] = (await this.dataSource.query(
      `SELECT v.status, v."statusReason", v."storeName",
              (SELECT r.number FROM vendor_requests r WHERE r."vendorId" = v.id AND r.type = 'suspension_appeal' AND r.status IN ('pending', 'under_review', 'needs_info') LIMIT 1) AS "openAppeal"
         FROM vendors v WHERE v.id = $1`,
      [s.vendorId],
    )) as { status: VendorStatus; statusReason: string | null; storeName: string; openAppeal: string | null }[];
    return { ...v, isOwner: s.isOwner };
  }

  @Get('closure-check')
  async closure(@CurrentUser() user: AuthUser) {
    return { blockers: await this.requests.closureBlockers((await this.store(user)).id) };
  }

  @Get(':id')
  async get(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.requests.get(id, (await this.store(user)).id);
  }

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Post()
  async create(@CurrentUser() user: AuthUser, @Body() dto: VendorRequestDto) {
    const s = await this.store(user);
    return this.requests.create(s.id, s.status, user, dto);
  }

  @Throttle({ default: { limit: 60, ttl: 60 * 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post(':id/reply')
  async reply(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: VendorRequestReplyDto) {
    return this.requests.reply((await this.store(user)).id, user, id, dto.note);
  }

  @HttpCode(HttpStatus.OK)
  @Post(':id/cancel')
  async cancel(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.requests.cancel((await this.store(user)).id, user, id);
  }

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Post(':id/documents')
  @UseInterceptors(docInterceptor)
  async upload(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.requests.addDocument((await this.store(user)).id, id, file);
  }

  @Get(':id/documents/:docId')
  async document(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Param('docId', uuid) docId: string,
    @Res() res: Response,
  ) {
    return this.requests.streamDocument(id, docId, (await this.store(user)).id, res);
  }
}

/** Approved stores only: allowed GST rates (for the product editor). */
@ApiTags('vendor / requests')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/tax-rates')
export class VendorTaxRatesController {
  constructor(private readonly rules: CatalogRulesService) {}

  @Can('store.products')
  @Get()
  async rates(@CurrentVendor() _vendor: VendorContext) {
    return { rates: await this.rules.allowedTaxRates() };
  }
}

@ApiTags('admin / requests')
@Roles(...STAFF_ROLES)
@Controller('admin/vendor-requests')
export class AdminVendorRequestsController {
  constructor(private readonly requests: VendorRequestsService) {}

  @Can('requests.manage', 'vendors.view')
  @Get()
  list(@Query() q: VendorRequestQueryDto) {
    return this.requests.list(q);
  }

  @Can('requests.manage', 'vendors.view')
  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.requests.get(id);
  }

  @Can('requests.manage')
  @HttpCode(HttpStatus.OK)
  @Post(':id/decision')
  decide(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: VendorRequestDecisionDto,
    @Req() req: Request,
  ) {
    return this.requests.decide(user, id, dto, req);
  }

  @Can('requests.manage', 'vendors.view')
  @Get(':id/documents/:docId')
  document(@Param('id', uuid) id: string, @Param('docId', uuid) docId: string, @Res() res: Response) {
    return this.requests.streamDocument(id, docId, null, res);
  }
}

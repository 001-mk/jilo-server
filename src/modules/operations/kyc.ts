import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { memoryStorage } from 'multer';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { detectImage, StorageService } from '../uploads/storage.service.js';

export const KYC_TYPES = [
  'pan',
  'gst_certificate',
  'identity',
  'address_proof',
  'bank_proof',
  'business_registration',
  'fssai',
  'other',
] as const;
export type KycType = (typeof KYC_TYPES)[number];
export const KYC_LABELS: Record<KycType, string> = {
  pan: 'PAN card',
  gst_certificate: 'GST registration certificate',
  identity: 'Owner identity proof (Aadhaar / passport / voter ID)',
  address_proof: 'Business address proof',
  bank_proof: 'Cancelled cheque or bank statement',
  business_registration: 'Business registration (Udyam / shop licence / incorporation)',
  fssai: 'FSSAI licence (food sellers)',
  other: 'Other document',
};
/** Needed before a seller can be marked verified. */
export const KYC_REQUIRED: KycType[] = ['pan', 'identity', 'bank_proof'];
const MAX_BYTES = 8 * 1024 * 1024;

export class KycUploadDto {
  @ApiProperty({ enum: KYC_TYPES }) @IsIn(KYC_TYPES) type: KycType;
}
export class KycDocumentDecisionDto {
  @ApiProperty({ enum: ['verified', 'rejected'] }) @IsIn(['verified', 'rejected']) status: 'verified' | 'rejected';
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
}
export class KycDecisionDto {
  @ApiProperty({ enum: ['verified', 'rejected', 'pending'] })
  @IsIn(['verified', 'rejected', 'pending'])
  status: 'verified' | 'rejected' | 'pending';
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
}

interface DocRow {
  id: string;
  vendorId: string;
  type: KycType;
  fileKey: string;
  fileName: string;
  contentType: string;
  size: number;
  status: 'pending' | 'verified' | 'rejected';
  note: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}

/** PDF or image, checked by magic bytes (never the browser's claim). */
function detectDocument(buf: Buffer): { mime: string; ext: string } | null {
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return { mime: 'application/pdf', ext: 'pdf' };
  const img = detectImage(buf);
  return img ? { mime: img.mime, ext: img.ext } : null;
}

/**
 * Seller KYC: documents are stored privately in R2 (not under the public CDN path) and streamed only
 * through the API to the seller who uploaded them and to staff with vendors.kyc.
 */
@Injectable()
export class KycService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  async vendorFor(userId: string): Promise<{ id: string; storeName: string; ownerId: string }> {
    const [v] = (await this.dataSource.query(`SELECT id, "storeName", "ownerId" FROM vendors WHERE "ownerId" = $1`, [
      userId,
    ])) as {
      id: string;
      storeName: string;
      ownerId: string;
    }[];
    if (!v) throw new NotFoundException('Apply to sell first');
    return v;
  }

  async overview(vendorId: string) {
    const [vendor] = (await this.dataSource.query(
      `SELECT "kycStatus", "kycNote", "kycReviewedAt", gstin, ("panEncrypted" IS NOT NULL) AS "hasPan", ("bankAccountEncrypted" IS NOT NULL) AS "hasBank"
         FROM vendors WHERE id = $1`,
      [vendorId],
    )) as Record<string, unknown>[];
    if (!vendor) throw new NotFoundException('Seller not found');
    const documents = (await this.dataSource.query(
      `SELECT id, type, "fileName", "contentType", size, status, note, "reviewedAt", "createdAt" FROM vendor_documents WHERE "vendorId" = $1 ORDER BY "createdAt" DESC`,
      [vendorId],
    )) as Omit<DocRow, 'fileKey' | 'vendorId'>[];
    const verified = new Set(documents.filter((d) => d.status === 'verified').map((d) => d.type));
    return {
      ...vendor,
      documents: documents.map((d) => ({ ...d, label: KYC_LABELS[d.type] ?? d.type })),
      required: KYC_REQUIRED.map((type) => ({
        type,
        label: KYC_LABELS[type],
        verified: verified.has(type),
        uploaded: documents.some((d) => d.type === type),
      })),
      types: KYC_TYPES.map((type) => ({ type, label: KYC_LABELS[type], required: KYC_REQUIRED.includes(type) })),
    };
  }

  async upload(user: AuthUser, type: KycType, file: Express.Multer.File | undefined) {
    if (!this.storage.enabled) throw new BadRequestException('File storage is not configured');
    if (!file?.buffer?.length) throw new BadRequestException('Choose a file');
    if (file.size > MAX_BYTES) throw new BadRequestException('The file must be at most 8 MB');
    const kind = detectDocument(file.buffer);
    if (!kind) throw new BadRequestException('Upload a PDF, JPEG, PNG or WebP file');
    const vendor = await this.vendorFor(user.id);
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM vendor_documents WHERE "vendorId" = $1`,
      [vendor.id],
    )) as {
      n: number;
    }[];
    if (n >= 40) throw new BadRequestException('Too many documents: remove old ones first');
    const key = `private/kyc/${vendor.id}/${randomUUID()}.${kind.ext}`;
    await this.storage.putPrivate(key, file.buffer, kind.mime);
    const name = (file.originalname || `${type}.${kind.ext}`).replace(/[^\w.\- ]+/g, '_').slice(0, 200);
    const [doc] = (await this.dataSource.query(
      `INSERT INTO vendor_documents ("vendorId", type, "fileKey", "fileName", "contentType", size) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [vendor.id, type, key, name, kind.mime, file.size],
    )) as { id: string }[];
    // Any new document puts the store back in the review queue (unless already verified).
    await this.dataSource.query(
      `UPDATE vendors SET "kycStatus" = 'pending' WHERE id = $1 AND "kycStatus" <> 'verified'`,
      [vendor.id],
    );
    void this.notifications.toStaff({
      type: 'kyc.submitted',
      title: `KYC document from ${vendor.storeName}`,
      body: KYC_LABELS[type],
      link: `/vendors?id=${vendor.id}&tab=kyc`,
    });
    return { id: doc!.id };
  }

  async remove(user: AuthUser, id: string) {
    const vendor = await this.vendorFor(user.id);
    const doc = await this.doc(id, vendor.id);
    if (doc.status === 'verified')
      throw new BadRequestException('A verified document can only be replaced by the marketplace');
    await this.dataSource.query(`DELETE FROM vendor_documents WHERE id = $1`, [id]);
    await this.storage.deleteKey(doc.fileKey);
  }

  async stream(id: string, vendorId: string | null, res: Response) {
    const doc = await this.doc(id, vendorId);
    const body = await this.storage.read(doc.fileKey);
    res.set({
      'Content-Type': doc.contentType,
      'Content-Disposition': `inline; filename="${doc.fileName.replace(/"/g, '')}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    });
    res.send(body);
  }

  async decideDocument(vendorId: string, id: string, dto: KycDocumentDecisionDto, actor: AuthUser) {
    await this.doc(id, vendorId);
    if (dto.status === 'rejected' && !dto.note)
      throw new BadRequestException('Tell the seller what is wrong with the document');
    await this.dataSource.query(
      `UPDATE vendor_documents SET status = $2, note = $3, "reviewedById" = $4, "reviewedAt" = now() WHERE id = $1`,
      [id, dto.status, dto.note ?? null, actor.id],
    );
    this.audit.record({
      action: `kyc.document_${dto.status}`,
      entityType: 'vendor',
      entityId: vendorId,
      metadata: { documentId: id, by: actor.id },
    });
    return this.overview(vendorId);
  }

  async decide(vendorId: string, dto: KycDecisionDto, actor: AuthUser) {
    const current = await this.overview(vendorId);
    if (dto.status === 'verified') {
      const missing = current.required.filter((r) => !r.verified);
      if (missing.length)
        throw new BadRequestException(`Verify these documents first: ${missing.map((m) => m.label).join(', ')}`);
    }
    if (dto.status === 'rejected' && !dto.note) throw new BadRequestException('Tell the seller what to fix');
    await this.dataSource.query(
      `UPDATE vendors SET "kycStatus" = $2, "kycNote" = $3, "kycReviewedAt" = now() WHERE id = $1`,
      [vendorId, dto.status, dto.note ?? null],
    );
    const [v] = (await this.dataSource.query(`SELECT "ownerId", "storeName" FROM vendors WHERE id = $1`, [
      vendorId,
    ])) as { ownerId: string; storeName: string }[];
    if (v && dto.status !== 'pending') {
      void this.notifications.toUser(v.ownerId, {
        type: `kyc.${dto.status}`,
        title: dto.status === 'verified' ? 'Your store is KYC verified' : 'Your KYC documents need attention',
        body: dto.note ?? (dto.status === 'verified' ? 'Thanks: your identity and bank documents are verified.' : ''),
        link: '/store/profile',
      });
    }
    this.audit.record({
      action: `kyc.${dto.status}`,
      entityType: 'vendor',
      entityId: vendorId,
      metadata: { by: actor.id, note: dto.note },
    });
    return this.overview(vendorId);
  }

  /** Sellers waiting for KYC review (dashboard / vendors page). */
  queue() {
    return this.dataSource.query(
      `SELECT v.id, v."storeName", v."kycStatus", v.status, MAX(d."createdAt") AS "lastUpload",
              COUNT(d.id) FILTER (WHERE d.status = 'pending')::int AS "pendingDocuments"
         FROM vendors v JOIN vendor_documents d ON d."vendorId" = v.id
        WHERE v."kycStatus" = 'pending' GROUP BY v.id ORDER BY MAX(d."createdAt") ASC LIMIT 100`,
    );
  }

  private async doc(id: string, vendorId: string | null): Promise<DocRow> {
    const [doc] = (await this.dataSource.query(`SELECT * FROM vendor_documents WHERE id = $1`, [id])) as DocRow[];
    if (!doc || (vendorId && doc.vendorId !== vendorId)) throw new NotFoundException('Document not found');
    return doc;
  }
}

const uuid = new ParseUUIDPipe();
const fileInterceptor = FileInterceptor('file', {
  storage: memoryStorage(),
  limits: { fileSize: MAX_BYTES, files: 1, fields: 2 },
});

/** The store owner's own documents. Works before approval (part of the application). */
@ApiTags('vendor / kyc')
@Roles(Role.VENDOR, Role.CUSTOMER)
@Controller('vendor/kyc')
export class VendorKycController {
  constructor(private readonly kyc: KycService) {}

  @Get()
  async get(@CurrentUser() user: AuthUser) {
    return this.kyc.overview((await this.kyc.vendorFor(user.id)).id);
  }

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Post('documents')
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: { type: 'object', properties: { type: { type: 'string' }, file: { type: 'string', format: 'binary' } } },
  })
  @UseInterceptors(fileInterceptor)
  upload(
    @CurrentUser() user: AuthUser,
    @Body() dto: KycUploadDto,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.kyc.upload(user, dto.type, file);
  }

  @Get('documents/:id/file')
  async file(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Res() res: Response) {
    return this.kyc.stream(id, (await this.kyc.vendorFor(user.id)).id, res);
  }

  @Delete('documents/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.kyc.remove(user, id);
  }
}

@ApiTags('admin / kyc')
@Roles(...STAFF_ROLES)
@Controller('admin')
export class AdminKycController {
  constructor(private readonly kyc: KycService) {}

  @Can('vendors.kyc', 'vendors.view')
  @Get('kyc/queue')
  queue() {
    return this.kyc.queue();
  }

  @Can('vendors.kyc', 'vendors.view')
  @Get('vendors/:id/kyc')
  get(@Param('id', uuid) id: string) {
    return this.kyc.overview(id);
  }

  @Can('vendors.kyc')
  @Get('vendors/:id/kyc/documents/:docId/file')
  file(@Param('id', uuid) id: string, @Param('docId', uuid) docId: string, @Res() res: Response) {
    return this.kyc.stream(docId, id, res);
  }

  @Can('vendors.kyc')
  @Patch('vendors/:id/kyc/documents/:docId')
  decideDocument(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Param('docId', uuid) docId: string,
    @Body() dto: KycDocumentDecisionDto,
  ) {
    return this.kyc.decideDocument(id, docId, dto, user);
  }

  @Can('vendors.kyc')
  @Patch('vendors/:id/kyc')
  decide(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: KycDecisionDto) {
    return this.kyc.decide(id, dto, user);
  }
}

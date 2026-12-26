import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { LessThan, Repository } from 'typeorm';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { detectImage, IMAGE_KINDS, PDF_KIND, StorageService } from './storage.service.js';
import { Upload, UploadStatus } from './upload.entity.js';
import { DOCUMENT_FOLDERS, type PresignUploadDto, type UploadFolder } from './uploads.dto.js';

/** Which roles may upload into which folder. */
const FOLDER_ROLES: Record<UploadFolder, Role[]> = {
  avatars: [Role.CUSTOMER, Role.VENDOR, ...STAFF_ROLES],
  reviews: [Role.CUSTOMER, Role.VENDOR, ...STAFF_ROLES],
  returns: [Role.CUSTOMER, Role.VENDOR, ...STAFF_ROLES],
  /** Customization references and chat attachments (photos or PDF). */
  custom: [Role.CUSTOMER, Role.VENDOR, ...STAFF_ROLES],
  products: [Role.VENDOR, Role.ADMIN, Role.SUPER_ADMIN],
  stores: [Role.CUSTOMER, Role.VENDOR, Role.ADMIN, Role.SUPER_ADMIN],
  categories: [Role.ADMIN, Role.SUPER_ADMIN],
  blogs: [Role.ADMIN, Role.SUPER_ADMIN],
  banners: [Role.ADMIN, Role.SUPER_ADMIN],
};

const MAX_PENDING_PER_USER = 20;
/** Pending uploads older than this are deleted (also add an R2 lifecycle rule on tmp/). */
const PENDING_TTL_MS = 2 * 60 * 60 * 1000;

@Injectable()
export class UploadsService {
  private readonly logger = new Logger(UploadsService.name);

  constructor(
    @InjectRepository(Upload) private readonly uploads: Repository<Upload>,
    private readonly storage: StorageService,
  ) {}

  /**
   * Step 1 of a direct-to-R2 upload: returns a short-lived URL the browser PUTs the file to.
   * The file lands under tmp/ and is not usable anywhere until confirmed.
   */
  async presign(user: AuthUser, dto: PresignUploadDto) {
    this.assertFolderAllowed(user, dto.folder);
    if (dto.size > this.storage.maxBytes) {
      throw new PayloadTooLargeException(`Image must be at most ${this.storage.maxBytes} bytes`);
    }
    const kind = IMAGE_KINDS.find((k) => k.mime === dto.contentType)!;
    const pending = await this.uploads.countBy({ ownerId: user.id, status: UploadStatus.PENDING });
    if (pending >= MAX_PENDING_PER_USER) {
      throw new BadRequestException('Too many unfinished uploads. Confirm or wait before uploading more.');
    }

    const name = `${randomUUID()}.${kind.ext}`;
    const upload = await this.uploads.save(
      this.uploads.create({
        ownerId: user.id,
        folder: dto.folder,
        tmpKey: `tmp/${dto.folder}/${user.id}/${name}`,
        key: `${dto.folder}/${user.id}/${name}`,
        contentType: kind.mime,
        size: dto.size,
      }),
    );
    const uploadUrl = await this.storage.presignPut(upload.tmpKey, kind.mime, dto.size);
    return {
      uploadId: upload.id,
      uploadUrl,
      method: 'PUT' as const,
      headers: { 'Content-Type': kind.mime },
      expiresAt: new Date(Date.now() + this.storage.presignTtlSeconds * 1000),
    };
  }

  /**
   * Step 2: after the browser's PUT succeeded. The server checks the stored object's size and
   * magic bytes, then publishes it to its public key. Only then can its URL be saved on a product.
   */
  async confirm(user: AuthUser, id: string) {
    const upload = await this.uploads.findOneBy({ id, ownerId: user.id });
    if (!upload) throw new NotFoundException('Upload not found');
    if (upload.status === UploadStatus.READY) return this.view(upload);
    if (upload.status === UploadStatus.REJECTED) throw new BadRequestException('This upload was rejected');

    const head = await this.storage.head(upload.tmpKey);
    if (!head) throw new BadRequestException('File not received yet. Upload it to the provided URL first.');

    const reject = async (reason: string) => {
      await this.storage.deleteKey(upload.tmpKey);
      await this.uploads.update(upload.id, { status: UploadStatus.REJECTED, rejectReason: reason });
      throw new BadRequestException(reason);
    };

    if (head.size !== upload.size || head.size > this.storage.maxBytes) await reject('File size does not match');
    const kind = detectImage(await this.storage.readHead(upload.tmpKey));
    if (!kind || kind.mime !== upload.contentType) await reject('File is not a valid image of the declared type');

    await this.storage.publish(upload.tmpKey, upload.key, upload.contentType);
    await this.storage.deleteKey(upload.tmpKey);
    const url = this.storage.publicUrlFor(upload.key);
    await this.uploads.update(upload.id, { status: UploadStatus.READY, url, confirmedAt: new Date() });
    return this.view({ ...upload, status: UploadStatus.READY, url });
  }

  /** Small files can still be sent through the API (multipart). Validated the same way. */
  async uploadThroughServer(user: AuthUser, folder: UploadFolder, file: Express.Multer.File | undefined) {
    this.assertFolderAllowed(user, folder);
    if (!file?.buffer?.length) throw new BadRequestException('An image file is required');
    if (file.size > this.storage.maxBytes) {
      throw new PayloadTooLargeException(`Image must be at most ${this.storage.maxBytes} bytes`);
    }
    const allowsPdf = DOCUMENT_FOLDERS.includes(folder);
    const kind = detectImage(file.buffer) ?? (allowsPdf && PDF_KIND.test(file.buffer) ? PDF_KIND : undefined);
    if (!kind) {
      throw new BadRequestException(
        allowsPdf ? 'Only JPEG, PNG, WebP, GIF images or PDF files are allowed' : 'Only JPEG, PNG, WebP or GIF images are allowed',
      );
    }

    const key = `${folder}/${user.id}/${randomUUID()}.${kind.ext}`;
    // PDFs download instead of opening on the CDN origin (a PDF viewer can run embedded script).
    await this.storage.put(key, file.buffer, kind.mime, kind === PDF_KIND ? 'attachment' : 'inline');
    const url = this.storage.publicUrlFor(key);
    const upload = await this.uploads.save(
      this.uploads.create({
        ownerId: user.id,
        folder,
        tmpKey: key,
        key,
        contentType: kind.mime,
        size: file.size,
        status: UploadStatus.READY,
        url,
        confirmedAt: new Date(),
      }),
    );
    return this.view(upload);
  }

  @Cron(CronExpression.EVERY_HOUR, { name: 'purge-pending-uploads' })
  async purgeAbandoned(): Promise<void> {
    const stale = await this.uploads.find({
      where: { status: UploadStatus.PENDING, createdAt: LessThan(new Date(Date.now() - PENDING_TTL_MS)) },
      take: 500,
    });
    for (const upload of stale) {
      await this.storage.deleteKey(upload.tmpKey);
      await this.uploads.update(upload.id, { status: UploadStatus.REJECTED, rejectReason: 'expired' });
    }
    if (stale.length) this.logger.log(`Removed ${stale.length} abandoned uploads`);
  }

  private assertFolderAllowed(user: AuthUser, folder: UploadFolder): void {
    if (!FOLDER_ROLES[folder]?.includes(user.role)) throw new ForbiddenException('Not allowed to upload here');
  }

  private view(upload: Pick<Upload, 'id' | 'url' | 'contentType' | 'size' | 'status'>) {
    return {
      id: upload.id,
      url: upload.url,
      contentType: upload.contentType,
      size: upload.size,
      status: upload.status,
    };
  }
}

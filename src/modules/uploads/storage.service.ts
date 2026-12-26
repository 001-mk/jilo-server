import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { BadRequestException, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';

export interface ImageKind {
  mime: string;
  ext: string;
  test: (b: Buffer) => boolean;
}

export const IMAGE_KINDS: ImageKind[] = [
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/png',
    ext: 'png',
    test: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  },
  {
    mime: 'image/webp',
    ext: 'webp',
    test: (b) => b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP',
  },
  { mime: 'image/gif', ext: 'gif', test: (b) => ['GIF87a', 'GIF89a'].includes(b.subarray(0, 6).toString('ascii')) },
];

/** PDFs are accepted only where a folder allows documents (customization references). */
export const PDF_KIND: ImageKind = {
  mime: 'application/pdf',
  ext: 'pdf',
  test: (b) => b.subarray(0, 5).toString('ascii') === '%PDF-',
};

/** Detect the real image type from its first bytes (never trust filename or client Content-Type). */
export const detectImage = (head: Buffer): ImageKind | undefined => IMAGE_KINDS.find((k) => k.test(head));

const IMMUTABLE = 'public, max-age=31536000, immutable';

/**
 * Low-level Cloudflare R2 access (S3-compatible, zero egress, served through the CDN at R2_PUBLIC_URL).
 * SVG is deliberately not accepted: it can carry script.
 */
@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private readonly client: S3Client | null;
  private readonly bucket: string;
  private readonly publicUrl: string;
  readonly maxBytes: number;
  readonly presignTtlSeconds: number;

  constructor(config: ConfigService<AppConfig, true>) {
    const r2 = config.get('cloudflare', { infer: true }).r2;
    this.bucket = r2.bucket;
    this.publicUrl = r2.publicUrl;
    this.maxBytes = config.get('uploadMaxBytes', { infer: true });
    this.presignTtlSeconds = config.get('uploadPresignTtlSeconds', { infer: true });
    this.client =
      r2.accountId && r2.accessKeyId && r2.secretAccessKey && r2.bucket
        ? new S3Client({
            region: 'auto',
            endpoint: `https://${r2.accountId}.r2.cloudflarestorage.com`,
            credentials: { accessKeyId: r2.accessKeyId, secretAccessKey: r2.secretAccessKey },
          })
        : null;
    if (!this.client) this.logger.warn('Cloudflare R2 is not configured: image uploads are disabled');
  }

  publicUrlFor(key: string): string {
    return `${this.publicUrl}/${key}`;
  }

  /**
   * Presigned PUT. Content-Type and Content-Length are part of the signature, so R2 rejects
   * the upload if the browser sends a different type or size than the server approved.
   */
  presignPut(key: string, contentType: string, size: number): Promise<string> {
    return getSignedUrl(
      this.api(),
      new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: contentType, ContentLength: size }),
      { expiresIn: this.presignTtlSeconds, signableHeaders: new Set(['content-type', 'content-length']) },
    );
  }

  async head(key: string): Promise<{ size: number; contentType: string | undefined } | null> {
    try {
      const res = await this.api().send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: Number(res.ContentLength ?? 0), contentType: res.ContentType };
    } catch (err) {
      if ((err as { name?: string }).name === 'NotFound') return null;
      throw err;
    }
  }

  /** First bytes of an object, for magic-byte detection without downloading it all. */
  async readHead(key: string, bytes = 16): Promise<Buffer> {
    const res = await this.api().send(
      new GetObjectCommand({ Bucket: this.bucket, Key: key, Range: `bytes=0-${bytes - 1}` }),
    );
    return Buffer.from((await res.Body?.transformToByteArray()) ?? []);
  }

  /** Whole object (private files such as KYC documents, served through the API, never the CDN). */
  async read(key: string): Promise<Buffer> {
    const res = await this.api().send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    return Buffer.from((await res.Body?.transformToByteArray()) ?? []);
  }

  /** Private object: no public cache headers. */
  async putPrivate(key: string, body: Buffer, contentType: string): Promise<void> {
    await this.api().send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType, CacheControl: 'private, no-store' }),
    );
  }

  get enabled(): boolean {
    return Boolean(this.client);
  }

  async publish(fromKey: string, toKey: string, contentType: string): Promise<void> {
    await this.api().send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        CopySource: `${this.bucket}/${fromKey}`,
        Key: toKey,
        MetadataDirective: 'REPLACE',
        ContentType: contentType,
        CacheControl: IMMUTABLE,
        ContentDisposition: 'inline',
      }),
    );
  }

  async put(key: string, body: Buffer, contentType: string, disposition = 'inline'): Promise<void> {
    await this.api().send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
        CacheControl: IMMUTABLE,
        ContentDisposition: disposition,
      }),
    );
  }

  async deleteKey(key: string): Promise<void> {
    if (!this.client) return;
    await this.client
      .send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }))
      .catch((err: Error) => this.logger.warn(`Could not delete ${key}: ${err.message}`));
  }

  async delete(url: string): Promise<void> {
    if (!this.publicUrl || !this.isOwnUrl(url)) return;
    await this.deleteKey(url.slice(this.publicUrl.length + 1));
  }

  /**
   * True when the URL is a *published* object on our CDN. Pending files under tmp/
   * are never accepted. In dev without R2, any https URL is accepted.
   */
  isOwnUrl(url: string): boolean {
    if (!this.publicUrl) return url.startsWith('https://');
    if (!url.startsWith(`${this.publicUrl}/`) || url.includes('..')) return false;
    return !url.slice(this.publicUrl.length + 1).startsWith('tmp/');
  }

  assertOwnUrls(urls: (string | null | undefined)[]): void {
    for (const url of urls) {
      if (url && !this.isOwnUrl(url)) {
        throw new BadRequestException('Images must be uploaded and confirmed through /uploads first');
      }
    }
  }

  private api(): S3Client {
    if (!this.client) throw new ServiceUnavailableException('File storage is not configured');
    return this.client;
  }
}

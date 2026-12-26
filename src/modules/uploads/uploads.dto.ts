import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsInt, Max, Min } from 'class-validator';
import { IMAGE_KINDS } from './storage.service.js';

export const UPLOAD_FOLDERS = ['products', 'categories', 'stores', 'avatars', 'blogs', 'banners', 'reviews', 'returns', 'custom'] as const;
/** Folders that also take PDF documents (multipart route only). */
export const DOCUMENT_FOLDERS: readonly UploadFolder[] = ['custom'];
export type UploadFolder = (typeof UPLOAD_FOLDERS)[number];

const MIME_TYPES = IMAGE_KINDS.map((k) => k.mime);

export class PresignUploadDto {
  @ApiProperty({ enum: UPLOAD_FOLDERS }) @IsIn(UPLOAD_FOLDERS) folder: UploadFolder;

  @ApiProperty({ enum: MIME_TYPES }) @IsIn(MIME_TYPES) contentType: string;

  @ApiProperty({ description: 'Exact file size in bytes (the signature enforces it)' })
  @IsInt()
  @Min(1)
  @Max(20 * 1024 * 1024)
  size: number;
}

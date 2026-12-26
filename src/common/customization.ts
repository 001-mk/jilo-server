import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { trim } from '../modules/auth/dto/auth.dto.js';

/** Reference files a buyer may attach: photos or a PDF (logo, sketch, sample text). */
export const CUSTOM_FILE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'application/pdf'] as const;
export const MAX_CUSTOM_FILES = 5;
export const MAX_CUSTOM_DETAILS = 2000;

export interface CustomizationFile {
  url: string;
  name: string;
  contentType: string;
}

/** What the buyer asked the seller to make: stored on the cart line, then snapshotted onto the order item. */
export interface Customization {
  details: string;
  files: CustomizationFile[];
}

export class CustomizationFileDto {
  @ApiProperty({ description: 'URL returned by POST /uploads/files/custom' })
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  url: string;

  @ApiProperty({ description: 'Original file name, shown to the seller' })
  @trim()
  @IsString()
  @Length(1, 120)
  name: string;

  @ApiProperty({ enum: CUSTOM_FILE_TYPES })
  @IsIn(CUSTOM_FILE_TYPES)
  contentType: string;
}

export class CustomizationDto {
  @ApiProperty({
    description: 'What to make: text to print, size, colour, design notes…',
    maxLength: MAX_CUSTOM_DETAILS,
  })
  @trim()
  @IsString()
  @MaxLength(MAX_CUSTOM_DETAILS)
  details: string;

  @ApiPropertyOptional({ type: [CustomizationFileDto], maxItems: MAX_CUSTOM_FILES })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CUSTOM_FILES)
  @ValidateNested({ each: true })
  @Type(() => CustomizationFileDto)
  files?: CustomizationFileDto[];
}

/** Normalised customization, or null when the buyer gave nothing. */
export function cleanCustomization(input: CustomizationDto | null | undefined): Customization | null {
  if (!input) return null;
  const details = (input.details ?? '').trim();
  const files = (input.files ?? []).map((f) => ({ url: f.url, name: f.name.trim(), contentType: f.contentType }));
  return details || files.length ? { details, files } : null;
}

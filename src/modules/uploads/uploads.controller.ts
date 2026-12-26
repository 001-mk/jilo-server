import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { CurrentUser } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { DOCUMENT_FOLDERS, PresignUploadDto, UPLOAD_FOLDERS, type UploadFolder } from './uploads.dto.js';
import { UploadsService } from './uploads.service.js';

@ApiTags('uploads')
@Controller('uploads')
export class UploadsController {
  constructor(private readonly uploads: UploadsService) {}

  /** Direct-to-R2 upload, step 1. Then PUT the file to `uploadUrl` with the returned headers. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('presign')
  presign(@CurrentUser() user: AuthUser, @Body() dto: PresignUploadDto) {
    return this.uploads.presign(user, dto);
  }

  /** Direct-to-R2 upload, step 2. Returns the public URL to save on the product/profile. */
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post(':id/confirm')
  confirm(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.uploads.confirm(user, id);
  }

  /** Alternative for small images: multipart upload through the API. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('images/:folder')
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { image: { type: 'string', format: 'binary' } } } })
  @UseInterceptors(
    FileInterceptor('image', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 0 } }),
  )
  upload(
    @Param('folder') folder: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    if (!(UPLOAD_FOLDERS as readonly string[]).includes(folder)) throw new BadRequestException('Unknown upload folder');
    return this.uploads.uploadThroughServer(user, folder as UploadFolder, file);
  }

  /** Images or PDF documents (customization references, chat attachments). Multipart field: `file`. */
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('files/:folder')
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  @UseInterceptors(
    FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024, files: 1, fields: 0 } }),
  )
  uploadFile(
    @Param('folder') folder: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @CurrentUser() user: AuthUser,
  ) {
    if (!(DOCUMENT_FOLDERS as readonly string[]).includes(folder)) throw new BadRequestException('Unknown upload folder');
    return this.uploads.uploadThroughServer(user, folder as UploadFolder, file);
  }
}

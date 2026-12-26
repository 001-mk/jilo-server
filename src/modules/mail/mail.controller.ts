import {
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { ApiExcludeEndpoint, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { IsEmail, IsOptional, IsString, MaxLength } from 'class-validator';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { Public, Roles, SkipCsrf, Can } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { likeTerm } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { WebhookDedupService } from '../infra/webhook-dedup.service.js';
import { EmailSuppression, SuppressionReason } from './email-suppression.entity.js';
import { verifySvixSignature } from './svix.js';

interface ResendEvent {
  type: string;
  data?: { email_id?: string; to?: string[]; bounce?: { type?: string; message?: string } };
}

class SuppressDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(300) detail?: string;
}

@ApiTags('mail')
@Controller()
export class MailController {
  private readonly logger = new Logger(MailController.name);
  private readonly webhookSecret: string;

  constructor(
    @InjectRepository(EmailSuppression) private readonly suppressions: Repository<EmailSuppression>,
    private readonly dedup: WebhookDedupService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.webhookSecret = config.get('mail', { infer: true }).resendWebhookSecret;
  }

  /**
   * Resend → Webhooks: URL https://api.example.com/api/v1/mail/resend/webhook,
   * events email.bounced and email.complained. Signed with Svix (svix-* headers).
   */
  @Public()
  @SkipCsrf()
  @SkipThrottle()
  @ApiExcludeEndpoint()
  @HttpCode(HttpStatus.OK)
  @Post('mail/resend/webhook')
  async webhook(@Req() req: Request) {
    const headers = {
      id: req.get('svix-id'),
      timestamp: req.get('svix-timestamp'),
      signature: req.get('svix-signature'),
    };
    if (!req.rawBody || !verifySvixSignature(this.webhookSecret, headers, req.rawBody)) {
      throw new ForbiddenException('Invalid webhook signature');
    }
    const event = JSON.parse(req.rawBody.toString('utf8')) as ResendEvent;

    await this.dedup.once('resend', headers.id, event.type, async () => {
      const reason =
        event.type === 'email.complained'
          ? SuppressionReason.COMPLAINED
          : event.type === 'email.bounced' && event.data?.bounce?.type?.toLowerCase() !== 'transient'
            ? SuppressionReason.BOUNCED
            : null;
      if (!reason) return;
      for (const email of event.data?.to ?? []) {
        await this.suppress(email, reason, event.data?.bounce?.message ?? null);
      }
    });
    return { received: true };
  }

  @Roles(...STAFF_ROLES)
  @Can('enquiries.manage')
  @Get('admin/email-suppressions')
  async list(@Query() query: PaginationQueryDto) {
    const qb = this.suppressions
      .createQueryBuilder('s')
      .orderBy('s.createdAt', 'DESC')
      .skip(query.skip)
      .take(query.limit);
    if (query.search) qb.where('s.email ILIKE :term', { term: likeTerm(query.search) });
    const [items, total] = await qb.getManyAndCount();
    return paginate(items, total, query);
  }

  @Roles(...STAFF_ROLES)
  @Can('email.manage')
  @Post('admin/email-suppressions')
  async add(@Body() dto: SuppressDto, @Req() req: Request) {
    await this.suppress(dto.email, SuppressionReason.MANUAL, dto.detail ?? null);
    this.audit.record({ action: 'mail.suppressed', metadata: { email: dto.email }, req });
    return { suppressed: true };
  }

  /** E.g. after a customer fixed their mailbox; we will email them again. */
  @Roles(...STAFF_ROLES)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('email.manage')
  @Delete('admin/email-suppressions/:email')
  async remove(@Param('email') email: string, @Req() req: Request) {
    await this.suppressions.delete({ email: email.trim().toLowerCase().slice(0, 254) });
    this.audit.record({ action: 'mail.unsuppressed', metadata: { email }, req });
  }

  private async suppress(email: string, reason: SuppressionReason, detail: string | null): Promise<void> {
    await this.suppressions
      .createQueryBuilder()
      .insert()
      .values({ email: email.trim().toLowerCase().slice(0, 254), reason, detail: detail?.slice(0, 300) ?? null })
      .orIgnore()
      .execute();
    this.logger.log(`Suppressed ${reason} address`);
  }
}

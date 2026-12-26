import { Controller, Get, Query } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectRepository } from '@nestjs/typeorm';
import { IsOptional, IsString, IsUUID, Matches, MaxLength } from 'class-validator';
import { In, Repository } from 'typeorm';
import { Roles, Can } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import { PaginationQueryDto, paginate } from '../../common/utils/pagination.js';
import type { AppConfig } from '../../config/configuration.js';
import { User } from '../users/entities/user.entity.js';
import { AuditService } from './audit.service.js';

export class AuditQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ example: 'admin.vendor_approved' })
  @IsOptional()
  @Matches(/^[a-z0-9_.]{1,80}$/)
  action?: string;

  @ApiPropertyOptional() @IsOptional() @IsUUID() actorId?: string;
  @ApiPropertyOptional({ example: 'vendor' }) @IsOptional() @IsString() @MaxLength(40) entityType?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(64) entityId?: string;
}

@ApiTags('admin / audit')
@Roles(...STAFF_ROLES)
@Controller('admin')
export class AdminAuditController {
  constructor(
    private readonly audit: AuditService,
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  /** Security and operations trail, newest first, with the acting user's email resolved. */
  @Can('audit.view')
  @Get('audit-logs')
  async logs(@Query() query: AuditQueryDto) {
    const { items, total } = await this.audit.list(query.page, query.limit, {
      action: query.action,
      actorId: query.actorId,
      entityType: query.entityType,
      entityId: query.entityId,
    });
    const actorIds = [...new Set(items.map((i) => i.actorId).filter((id): id is string => Boolean(id)))];
    const actors = actorIds.length
      ? await this.users.find({ where: { id: In(actorIds) }, select: { id: true, email: true } })
      : [];
    const emails = new Map(actors.map((a) => [a.id, a.email]));
    return paginate(
      items.map((i) => ({ ...i, actorEmail: i.actorId ? (emails.get(i.actorId) ?? null) : null })),
      total,
      query,
    );
  }

  /** Effective platform configuration (from the server environment). Never includes secrets. */
  @Can('platform.view')
  @Get('platform')
  platform() {
    const c = (key: keyof AppConfig) => this.config.get(key, { infer: true });
    const auth = c('auth') as AppConfig['auth'];
    const cloudflare = c('cloudflare') as AppConfig['cloudflare'];
    const mail = c('mail') as AppConfig['mail'];
    const razorpay = c('razorpay') as AppConfig['razorpay'];
    const courier = c('courier') as AppConfig['courier'];
    return {
      appName: c('appName'),
      environment: c('env'),
      webAppUrl: c('webAppUrl'),
      corsOrigins: c('corsOrigins'),
      commerce: c('commerce'),
      security: {
        accessTokenMinutes: Math.round(auth.accessTtlSeconds / 60),
        refreshTokenDays: auth.refreshTtlDays,
        loginMaxAttempts: auth.loginMaxAttempts,
        loginLockMinutes: auth.loginLockMinutes,
        mfaRequiredForMoney: auth.mfaRequiredForMoney,
        turnstileEnabled: Boolean(cloudflare.turnstileSecret),
        cloudflareOnly: cloudflare.onlyAllowCloudflare,
      },
      integrations: {
        email: Boolean(mail.resendApiKey),
        emailFrom: mail.fromAddress,
        adminAlertEmails: mail.adminAlertEmails,
        razorpay: Boolean(razorpay.keyId && razorpay.keySecret),
        razorpayWebhook: Boolean(razorpay.webhookSecret),
        razorpayX: Boolean(razorpay.xAccountNumber),
        courier: courier.provider,
        storage: Boolean(cloudflare.r2.bucket && cloudflare.r2.accessKeyId),
      },
      uploadMaxBytes: c('uploadMaxBytes'),
    };
  }
}

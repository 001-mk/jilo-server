import {
  Body,
  Controller,
  Get,
  Global,
  HttpCode,
  HttpStatus,
  Injectable,
  Logger,
  Module,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import type { Request } from 'express';
import {
  IsIn,
  IsObject,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  Validate,
  ValidateNested,
  ValidatorConstraint,
  type ValidatorConstraintInterface,
} from 'class-validator';
import { InjectDataSource, TypeOrmModule } from '@nestjs/typeorm';
import { DataSource, In, IsNull, LessThan } from 'typeorm';
import { CurrentUser, Public } from '../../common/decorators.js';
import { STAFF_ROLES, UserStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { User } from '../users/entities/user.entity.js';
import { Notification } from './notification.entity.js';
import { isPushEndpoint, PushService } from './push.service.js';

@ValidatorConstraint({ name: 'pushEndpoint' })
class PushEndpoint implements ValidatorConstraintInterface {
  validate(v: unknown) {
    return typeof v === 'string' && isPushEndpoint(v);
  }
  defaultMessage() {
    return 'Not a browser push service address';
  }
}

export interface NotificationInput {
  type: string;
  title: string;
  body?: string;
  link?: string | null;
}

const RETENTION_DAYS = 90;

/**
 * In-app notifications (the bell). Sending never throws: a failed notification must not
 * undo or block the business action that caused it.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly push: PushService,
  ) {}

  private get repo() {
    return this.dataSource.getRepository(Notification);
  }

  async toUsers(userIds: string[], input: NotificationInput): Promise<void> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return;
    try {
      await this.repo.insert(
        ids.map((userId) => ({
          userId,
          type: input.type,
          title: input.title.slice(0, 160),
          body: (input.body ?? '').slice(0, 500),
          link: input.link ?? null,
        })),
      );
      // Also to the user's browsers that have push turned on (never blocks or throws).
      this.push.send(ids, input);
    } catch (err) {
      this.logger.warn(`Notification "${input.type}" not saved: ${(err as Error).message}`);
    }
  }

  toUser(userId: string, input: NotificationInput) {
    return this.toUsers([userId], input);
  }

  /** A seller's store: the owner and every team member. */
  async toVendor(vendorId: string, input: NotificationInput): Promise<void> {
    const rows = (await this.dataSource
      .query(
        `SELECT "ownerId" AS id FROM vendors WHERE id = $1 UNION SELECT "userId" FROM vendor_members WHERE "vendorId" = $1`,
        [vendorId],
      )
      .catch(() => [])) as { id: string }[];
    await this.toUsers(
      rows.map((r) => r.id),
      input,
    );
  }

  /** Every active staff member (support, admins, super admins). */
  async toStaff(input: NotificationInput): Promise<void> {
    const staff = await this.dataSource
      .getRepository(User)
      .find({ where: { role: In(STAFF_ROLES), status: UserStatus.ACTIVE }, select: { id: true }, take: 200 })
      .catch(() => []);
    await this.toUsers(
      staff.map((u) => u.id),
      input,
    );
  }

  async list(userId: string, query: PaginationQueryDto & { unread?: string }) {
    const where = { userId, ...(query.unread === 'true' ? { readAt: IsNull() } : {}) };
    const [items, total] = await this.repo.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items, total, query);
  }

  async unreadCount(userId: string) {
    return { count: await this.repo.countBy({ userId, readAt: IsNull() }) };
  }

  async markRead(userId: string, id: string) {
    await this.repo.update({ id, userId, readAt: IsNull() }, { readAt: new Date() });
  }

  async markAllRead(userId: string) {
    await this.repo.update({ userId, readAt: IsNull() }, { readAt: new Date() });
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM, { name: 'purge-notifications' })
  async purge(): Promise<void> {
    const cutoff = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const { affected } = await this.repo.delete({ createdAt: LessThan(cutoff) });
    if (affected) this.logger.log(`Purged ${affected} old notifications`);
  }
}

class NotificationQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['true', 'false'] }) @IsOptional() @IsIn(['true', 'false']) unread?: string;
}

class PushKeysDto {
  @ApiProperty() @IsString() @Length(20, 200) p256dh: string;
  @ApiProperty() @IsString() @Length(8, 100) auth: string;
}
class PushSubscribeDto {
  @ApiProperty() @IsString() @MaxLength(1000) @Validate(PushEndpoint) endpoint: string;
  @ApiProperty({ type: PushKeysDto }) @IsObject() @ValidateNested() @Type(() => PushKeysDto) keys: PushKeysDto;
}
class PushUnsubscribeDto {
  @ApiProperty() @IsString() @MaxLength(1000) endpoint: string;
}

@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly push: PushService,
  ) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: NotificationQueryDto) {
    return this.notifications.list(user.id, query);
  }

  @Get('unread-count')
  unread(@CurrentUser() user: AuthUser) {
    return this.notifications.unreadCount(user.id);
  }

  /** The VAPID public key the browser needs to subscribe, or null when push is off. */
  @Public()
  @Get('push/key')
  pushKey() {
    return { publicKey: this.push.publicKey };
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('push/subscribe')
  subscribe(@CurrentUser() user: AuthUser, @Body() dto: PushSubscribeDto, @Req() req: Request) {
    return this.push.subscribe(user.id, dto, req.get?.('user-agent'));
  }

  @HttpCode(HttpStatus.OK)
  @Post('push/unsubscribe')
  unsubscribe(@CurrentUser() user: AuthUser, @Body() dto: PushUnsubscribeDto) {
    return this.push.unsubscribe(user.id, dto.endpoint);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('read-all')
  readAll(@CurrentUser() user: AuthUser) {
    return this.notifications.markAllRead(user.id);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Post(':id/read')
  read(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.notifications.markRead(user.id, id);
  }
}

@Global()
@Module({
  imports: [TypeOrmModule.forFeature([Notification])],
  controllers: [NotificationsController],
  providers: [NotificationsService, PushService],
  exports: [NotificationsService, PushService],
})
export class NotificationsModule {}

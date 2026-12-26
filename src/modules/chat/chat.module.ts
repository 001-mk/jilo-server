import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { DataSource, type EntityManager } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { CustomizationFileDto, MAX_CUSTOM_FILES, type CustomizationFile } from '../../common/customization.js';
import { Role } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { trim } from '../auth/dto/auth.dto.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { StorageService } from '../uploads/storage.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

export const MAX_MESSAGE_LENGTH = 2000;
const PAGE_SIZE = 50;
type Side = 'customer' | 'vendor';

class SendMessageDto {
  @ApiPropertyOptional({ maxLength: MAX_MESSAGE_LENGTH })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(MAX_MESSAGE_LENGTH)
  body?: string;

  @ApiPropertyOptional({ type: [CustomizationFileDto], description: 'Files from POST /uploads/files/custom' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_CUSTOM_FILES)
  @ValidateNested({ each: true })
  @Type(() => CustomizationFileDto)
  attachments?: CustomizationFileDto[];

  @ApiPropertyOptional({ description: 'Product the message is about (shown as a card)' })
  @IsOptional()
  @IsUUID()
  productId?: string;
}

class StartChatDto extends SendMessageDto {
  @ApiPropertyOptional({ description: 'Store to message. Optional when productId is given.' })
  @IsOptional()
  @IsUUID()
  vendorId?: string;
}

class ChatListQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Only conversations with unread messages' })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    value === 'true' || value === true ? true : value === 'false' ? false : value,
  )
  @IsBoolean()
  unread?: boolean;
}

class MessagesQueryDto {
  @ApiPropertyOptional({ description: 'Older page: messages sent before this time' })
  @IsOptional()
  @IsISO8601()
  before?: string;
}

interface ConversationRow {
  id: string;
  vendorId: string;
  customerId: string;
  productId: string | null;
  customerUnread: number;
  vendorUnread: number;
}

const PRODUCT_CARD = `json_build_object('id', p.id, 'name', p.name, 'slug', p.slug, 'imageUrl', p.images->0->>'url')`;

/**
 * Buyer–seller chat: one conversation per customer and store. Customers start conversations
 * (from a product or shop page); sellers can only reply, so stores cannot cold-message shoppers.
 * Contact details are never shared; everything stays on the marketplace.
 */
@Injectable()
export class ChatService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  // ---------- customer ----------

  /** Opens (or reuses) the conversation with a store and sends the first message. */
  async start(user: AuthUser, dto: StartChatDto) {
    let vendorId = dto.vendorId;
    if (dto.productId) {
      const [p] = (await this.dataSource.query(`SELECT "vendorId" FROM products WHERE id = $1 AND status = 'active'`, [
        dto.productId,
      ])) as { vendorId: string }[];
      if (!p) throw new NotFoundException('Product not found');
      if (vendorId && vendorId !== p.vendorId) throw new BadRequestException('This product belongs to another store');
      vendorId = p.vendorId;
    }
    if (!vendorId) throw new BadRequestException('Choose a store or product to ask about');
    const [store] = (await this.dataSource.query(
      `SELECT id, "ownerId" FROM vendors WHERE id = $1 AND status = 'approved'`,
      [vendorId],
    )) as { id: string; ownerId: string }[];
    if (!store) throw new NotFoundException('Store not found');
    if (await this.isStoreTeam(user.id, store)) throw new BadRequestException('You cannot message your own store');
    this.assertContent(dto);

    const [row] = (await this.dataSource.query(
      `INSERT INTO chat_conversations ("vendorId", "customerId", "productId") VALUES ($1, $2, $3)
       ON CONFLICT ("vendorId", "customerId") DO UPDATE SET "productId" = COALESCE(EXCLUDED."productId", chat_conversations."productId")
       RETURNING id`,
      [vendorId, user.id, dto.productId ?? null],
    )) as { id: string }[];
    const message = await this.send(row!.id, 'customer', user.id, dto);
    return { conversationId: row!.id, message };
  }

  /** The shopper's conversation with a store, if any (product page: "Continue chat"). */
  async withStore(userId: string, vendorId: string) {
    const [row] = (await this.dataSource.query(
      `SELECT id, "customerUnread" AS unread FROM chat_conversations WHERE "vendorId" = $1 AND "customerId" = $2`,
      [vendorId, userId],
    )) as { id: string; unread: number }[];
    return { conversationId: row?.id ?? null, unread: row?.unread ?? 0 };
  }

  // ---------- both sides ----------

  async list(side: Side, ownerId: string, query: ChatListQueryDto) {
    const params: unknown[] = [ownerId];
    const own = side === 'customer' ? 'c."customerId"' : 'c."vendorId"';
    const unreadCol = side === 'customer' ? 'c."customerUnread"' : 'c."vendorUnread"';
    let where = `${own} = $1`;
    if (query.unread) where += ` AND ${unreadCol} > 0`;
    if (query.search) {
      params.push(`%${query.search.replace(/[%_\\]/g, '\\$&')}%`);
      where +=
        side === 'customer'
          ? ` AND (v."storeName" ILIKE $${params.length} OR c."lastMessage" ILIKE $${params.length})`
          : ` AND (u."firstName" ILIKE $${params.length} OR p.name ILIKE $${params.length} OR c."lastMessage" ILIKE $${params.length})`;
    }
    const from = `FROM chat_conversations c
      JOIN vendors v ON v.id = c."vendorId"
      JOIN users u ON u.id = c."customerId"
      LEFT JOIN products p ON p.id = c."productId"
      WHERE ${where}`;
    const [{ total }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS total ${from}`, params)) as {
      total: number;
    }[];
    const rows = (await this.dataSource.query(
      `SELECT c.id, c."lastMessage", c."lastSender", c."lastMessageAt", ${unreadCol} AS unread, c."createdAt",
              json_build_object('id', v.id, 'storeName', v."storeName", 'slug', v.slug, 'logoUrl', v."logoUrl") AS store,
              json_build_object('name', TRIM(u."firstName" || ' ' || COALESCE(LEFT(u."lastName", 1), ''))) AS customer,
              CASE WHEN p.id IS NULL THEN NULL ELSE ${PRODUCT_CARD} END AS product
         ${from}
        ORDER BY ${unreadCol} > 0 DESC, c."lastMessageAt" DESC
        OFFSET ${query.skip} LIMIT ${query.limit}`,
      params,
    )) as Record<string, unknown>[];
    return paginate(rows, total, query);
  }

  /** Newest page of messages (ascending), and the conversation is marked read for this side. */
  async messages(side: Side, ownerId: string, id: string, query: MessagesQueryDto) {
    const conv = await this.owned(side, ownerId, id);
    const params: unknown[] = [conv.id];
    let older = '';
    if (query.before) {
      params.push(query.before);
      older = ` AND m."createdAt" < $2`;
    }
    const rows = (await this.dataSource.query(
      `SELECT m.id, m."senderRole", m.body, m.attachments, m."createdAt",
              CASE WHEN p.id IS NULL THEN NULL ELSE ${PRODUCT_CARD} END AS product
         FROM chat_messages m LEFT JOIN products p ON p.id = m."productId"
        WHERE m."conversationId" = $1${older}
        ORDER BY m."createdAt" DESC LIMIT ${PAGE_SIZE + 1}`,
      params,
    )) as Record<string, unknown>[];
    const hasMore = rows.length > PAGE_SIZE;
    const items = rows.slice(0, PAGE_SIZE).reverse();

    if (!query.before) {
      await this.dataSource.query(
        `UPDATE chat_conversations SET ${side === 'customer' ? '"customerUnread"' : '"vendorUnread"'} = 0 WHERE id = $1`,
        [conv.id],
      );
    }
    return { conversation: await this.header(side, conv), items, hasMore };
  }

  async reply(side: Side, ownerId: string, senderId: string, id: string, dto: SendMessageDto) {
    const conv = await this.owned(side, ownerId, id);
    this.assertContent(dto);
    return this.send(conv.id, side, senderId, dto);
  }

  async unreadCount(side: Side, ownerId: string) {
    const col = side === 'customer' ? '"customerUnread"' : '"vendorUnread"';
    const own = side === 'customer' ? '"customerId"' : '"vendorId"';
    const [row] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE ${col} > 0)::int AS conversations, COALESCE(SUM(${col}), 0)::int AS messages
         FROM chat_conversations WHERE ${own} = $1`,
      [ownerId],
    )) as { conversations: number; messages: number }[];
    return { conversations: row?.conversations ?? 0, messages: row?.messages ?? 0 };
  }

  // ---------- internals ----------

  private async send(conversationId: string, side: Side, senderId: string, dto: SendMessageDto) {
    const body = (dto.body ?? '').trim();
    const attachments: CustomizationFile[] = (dto.attachments ?? []).map((a) => ({
      url: a.url,
      name: a.name.trim(),
      contentType: a.contentType,
    }));
    this.storage.assertOwnUrls(attachments.map((a) => a.url));

    const { message, conv } = await this.dataSource.transaction(async (manager) => {
      const conv = await this.lock(manager, conversationId);
      const productId = dto.productId ? await this.productFor(manager, conv.vendorId, dto.productId) : null;
      const [message] = (await manager.query(
        `INSERT INTO chat_messages ("conversationId", "senderRole", "senderId", body, attachments, "productId")
         VALUES ($1, $2, $3, $4, $5::jsonb, $6) RETURNING id, "senderRole", body, attachments, "createdAt", "productId"`,
        [conversationId, side, senderId, body, JSON.stringify(attachments), productId],
      )) as Record<string, unknown>[];
      const preview = (
        body || (attachments.length ? `📎 ${attachments.length} file${attachments.length > 1 ? 's' : ''}` : '')
      ).slice(0, 200);
      // The sender has read everything; the other side gains one unread message.
      // A shopper's product card also becomes what the conversation is "about".
      await manager.query(
        `UPDATE chat_conversations SET "lastMessage" = $2, "lastSender" = $3::varchar, "lastMessageAt" = now(),
           "customerUnread" = CASE WHEN $3::varchar = 'customer' THEN 0 ELSE "customerUnread" + 1 END,
           "vendorUnread" = CASE WHEN $3::varchar = 'vendor' THEN 0 ELSE "vendorUnread" + 1 END,
           "productId" = CASE WHEN $3::varchar = 'customer' THEN COALESCE($4::uuid, "productId") ELSE "productId" END
         WHERE id = $1`,
        [conversationId, preview, side, productId],
      );
      return { message: message!, conv };
    });

    // One notification per unread streak, not one per message.
    const otherUnread = side === 'customer' ? conv.vendorUnread : conv.customerUnread;
    if (otherUnread === 0) void this.notifyOther(side, conv, body);

    const product = message.productId
      ? ((
          (await this.dataSource.query(`SELECT ${PRODUCT_CARD} AS card FROM products p WHERE p.id = $1`, [
            message.productId,
          ])) as { card: unknown }[]
        )[0]?.card ?? null)
      : null;
    return { ...message, productId: undefined, product };
  }

  private async notifyOther(side: Side, conv: ConversationRow, body: string) {
    const text = body ? body.slice(0, 140) : 'Sent you a file';
    if (side === 'customer') {
      const [u] = (await this.dataSource.query(`SELECT "firstName" FROM users WHERE id = $1`, [conv.customerId])) as {
        firstName: string;
      }[];
      await this.notifications.toVendor(conv.vendorId, {
        type: 'chat.message',
        title: `New message from ${u?.firstName || 'a customer'}`,
        body: text,
        link: `/messages?id=${conv.id}`,
      });
    } else {
      const [v] = (await this.dataSource.query(`SELECT "storeName" FROM vendors WHERE id = $1`, [conv.vendorId])) as {
        storeName: string;
      }[];
      await this.notifications.toUser(conv.customerId, {
        type: 'chat.message',
        title: `${v?.storeName ?? 'The seller'} replied to you`,
        body: text,
        link: `/my-profile/messages?id=${conv.id}`,
      });
    }
  }

  /** Conversation header: the other party, the product it is about and (for sellers) the buyer's recent orders here. */
  private async header(side: Side, conv: ConversationRow) {
    const [row] = (await this.dataSource.query(
      `SELECT json_build_object('id', v.id, 'storeName', v."storeName", 'slug', v.slug, 'logoUrl', v."logoUrl",
                'city', v.address->>'city', 'onHoliday', COALESCE(v."holidayUntil" > now(), false)) AS store,
              json_build_object('name', TRIM(u."firstName" || ' ' || COALESCE(LEFT(u."lastName", 1), ''))) AS customer,
              CASE WHEN p.id IS NULL THEN NULL ELSE ${PRODUCT_CARD} END AS product
         FROM chat_conversations c JOIN vendors v ON v.id = c."vendorId" JOIN users u ON u.id = c."customerId"
         LEFT JOIN products p ON p.id = c."productId" WHERE c.id = $1`,
      [conv.id],
    )) as Record<string, unknown>[];
    const orders =
      side === 'vendor'
        ? await this.dataSource.query(
            `SELECT vo.id, vo."vendorOrderNumber", vo.status, vo.total::float8 AS total, o."createdAt",
                    EXISTS (SELECT 1 FROM order_items oi WHERE oi."vendorOrderId" = vo.id AND oi.customization IS NOT NULL) AS customized
               FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId"
              WHERE vo."vendorId" = $1 AND o."userId" = $2 ORDER BY o."createdAt" DESC LIMIT 5`,
            [conv.vendorId, conv.customerId],
          )
        : undefined;
    return { id: conv.id, ...row, ...(orders ? { orders } : {}) };
  }

  private async owned(side: Side, ownerId: string, id: string): Promise<ConversationRow> {
    const [conv] = (await this.dataSource.query(
      `SELECT id, "vendorId", "customerId", "productId", "customerUnread", "vendorUnread" FROM chat_conversations
        WHERE id = $1 AND ${side === 'customer' ? '"customerId"' : '"vendorId"'} = $2`,
      [id, ownerId],
    )) as ConversationRow[];
    if (!conv) throw new NotFoundException('Conversation not found');
    return conv;
  }

  private async lock(manager: EntityManager, id: string): Promise<ConversationRow> {
    const [conv] = (await manager.query(
      `SELECT id, "vendorId", "customerId", "productId", "customerUnread", "vendorUnread" FROM chat_conversations WHERE id = $1 FOR UPDATE`,
      [id],
    )) as ConversationRow[];
    if (!conv) throw new NotFoundException('Conversation not found');
    return conv;
  }

  /** A product card may only point at the store's own products. */
  private async productFor(manager: EntityManager, vendorId: string, productId: string): Promise<string> {
    const [p] = (await manager.query(`SELECT id FROM products WHERE id = $1 AND "vendorId" = $2`, [
      productId,
      vendorId,
    ])) as {
      id: string;
    }[];
    if (!p) throw new BadRequestException('That product is not from this store');
    return p.id;
  }

  private assertContent(dto: SendMessageDto) {
    if (!dto.body?.trim() && !dto.attachments?.length)
      throw new BadRequestException('Write a message or attach a file');
  }

  private async isStoreTeam(userId: string, store: { id: string; ownerId: string }) {
    if (store.ownerId === userId) return true;
    const rows = (await this.dataSource
      .query(`SELECT 1 FROM vendor_members WHERE "vendorId" = $1 AND "userId" = $2`, [store.id, userId])
      .catch(() => [])) as unknown[];
    return rows.length > 0;
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('chat')
@Controller('chats')
export class ChatController {
  constructor(private readonly chat: ChatService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: ChatListQueryDto) {
    return this.chat.list('customer', user.id, query);
  }

  @Get('unread-count')
  unread(@CurrentUser() user: AuthUser) {
    return this.chat.unreadCount('customer', user.id);
  }

  @Get('with/:vendorId')
  withStore(@CurrentUser() user: AuthUser, @Param('vendorId', uuid) vendorId: string) {
    return this.chat.withStore(user.id, vendorId);
  }

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Post()
  start(@CurrentUser() user: AuthUser, @Body() dto: StartChatDto) {
    return this.chat.start(user, dto);
  }

  @Get(':id/messages')
  messages(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Query() query: MessagesQueryDto) {
    return this.chat.messages('customer', user.id, id, query);
  }

  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @Post(':id/messages')
  send(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: SendMessageDto) {
    return this.chat.reply('customer', user.id, user.id, id, dto);
  }
}

@ApiTags('vendor / chat')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/chats')
export class VendorChatController {
  constructor(private readonly chat: ChatService) {}

  @Can('store.messages')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() query: ChatListQueryDto) {
    return this.chat.list('vendor', vendor.id, query);
  }

  @Can('store.messages')
  @Get('unread-count')
  unread(@CurrentVendor() vendor: VendorContext) {
    return this.chat.unreadCount('vendor', vendor.id);
  }

  @Can('store.messages')
  @Get(':id/messages')
  messages(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Query() query: MessagesQueryDto) {
    return this.chat.messages('vendor', vendor.id, id, query);
  }

  @Can('store.messages')
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @Post(':id/messages')
  send(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: SendMessageDto,
  ) {
    return this.chat.reply('vendor', vendor.id, user.id, id, dto);
  }
}

@Module({
  controllers: [ChatController, VendorChatController],
  providers: [ChatService, ApprovedVendorGuard],
})
export class ChatModule {}

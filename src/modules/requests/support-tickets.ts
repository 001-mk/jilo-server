import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Length, MaxLength, ValidateIf } from 'class-validator';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';

/**
 * Support tickets. Customers open them (optionally about an order or one seller's package, which
 * brings that seller in), sellers open them to the marketplace, staff answer, assign, prioritise,
 * write internal notes and can lock a thread. Contact details are never exchanged: everyone talks
 * through the ticket, which is the record for complaints and disputes.
 */

export const TICKET_CATEGORIES = [
  'order',
  'delivery',
  'payment',
  'refund',
  'return',
  'product',
  'seller',
  'account',
  'payout',
  'technical',
  'complaint',
  'other',
] as const;
const TICKET_STATUSES = ['open', 'in_progress', 'waiting', 'resolved', 'closed'] as const;
const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
type TicketStatus = (typeof TICKET_STATUSES)[number];
type Author = 'customer' | 'seller' | 'staff';

export class CreateTicketDto {
  @ApiProperty({ enum: TICKET_CATEGORIES }) @IsIn(TICKET_CATEGORIES) category: (typeof TICKET_CATEGORIES)[number];
  @ApiProperty() @trim() @IsString() @Length(3, 160) subject: string;
  @ApiProperty() @trim() @IsString() @Length(5, 4000) message: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() orderId?: string;
  @ApiPropertyOptional({ description: "One seller's package of the order: that seller joins the ticket" })
  @IsOptional()
  @IsUUID()
  vendorOrderId?: string;
}

export class TicketReplyDto {
  @ApiProperty() @trim() @IsString() @Length(1, 4000) body: string;
  @ApiPropertyOptional({ description: 'Staff only: a note the customer and seller never see' })
  @IsOptional()
  @IsBoolean()
  internal?: boolean;
}

export class UpdateTicketDto {
  @ApiPropertyOptional({ enum: TICKET_STATUSES }) @IsOptional() @IsIn(TICKET_STATUSES) status?: TicketStatus;
  @ApiPropertyOptional({ enum: PRIORITIES }) @IsOptional() @IsIn(PRIORITIES) priority?: string;
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @ValidateIf((_o, v) => v !== null)
  @IsUUID()
  assignedToId?: string | null;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() sellerCanReply?: boolean;
  @ApiPropertyOptional({ description: 'Stops the customer and seller from writing (abuse)' })
  @IsOptional()
  @IsBoolean()
  locked?: boolean;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
}

export class TicketQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: [...TICKET_STATUSES, 'active'] })
  @IsOptional()
  @IsIn([...TICKET_STATUSES, 'active'])
  status?: string;
  @ApiPropertyOptional({ enum: TICKET_CATEGORIES }) @IsOptional() @IsIn(TICKET_CATEGORIES) category?: string;
  @ApiPropertyOptional({ enum: PRIORITIES }) @IsOptional() @IsIn(PRIORITIES) priority?: string;
  @ApiPropertyOptional({ enum: ['customer', 'vendor'] }) @IsOptional() @IsIn(['customer', 'vendor']) from?: string;
  @ApiPropertyOptional({ description: "'me', 'none' or a staff id" })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  assigned?: string;
}

interface TicketRow {
  id: string;
  number: string;
  createdById: string;
  requesterRole: 'customer' | 'vendor';
  customerId: string | null;
  vendorId: string | null;
  orderId: string | null;
  vendorOrderId: string | null;
  subject: string;
  status: TicketStatus;
  priority: string;
  assignedToId: string | null;
  sellerCanReply: boolean;
  locked: boolean;
  firstResponseAt: Date | null;
}

/** Who is looking at a ticket. */
type Viewer = { kind: 'customer'; userId: string } | { kind: 'seller'; vendorId: string } | { kind: 'staff' };

// ============================================================================================

@Injectable()
export class SupportTicketsService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
  ) {}

  private async row(id: string): Promise<TicketRow> {
    const [t] = (await this.dataSource.query(`SELECT * FROM support_tickets WHERE id = $1`, [id])) as TicketRow[];
    if (!t) throw new NotFoundException('Ticket not found');
    return t;
  }

  private canSee(t: TicketRow, v: Viewer): boolean {
    if (v.kind === 'staff') return true;
    if (v.kind === 'customer') return t.customerId === v.userId;
    return t.vendorId === v.vendorId && (t.requesterRole === 'vendor' || t.sellerCanReply);
  }

  async create(actor: AuthUser, dto: CreateTicketDto, as: { kind: 'customer' } | { kind: 'seller'; vendorId: string }) {
    let orderId: string | null = null;
    let vendorOrderId: string | null = null;
    let vendorId: string | null = as.kind === 'seller' ? as.vendorId : null;
    if (dto.orderId || dto.vendorOrderId) {
      if (as.kind === 'customer') {
        const [o] = (await this.dataSource.query(
          dto.vendorOrderId
            ? `SELECT o.id, vo.id AS "vendorOrderId", vo."vendorId" FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE vo.id = $1 AND o."userId" = $2`
            : `SELECT o.id, NULL AS "vendorOrderId", NULL AS "vendorId" FROM orders o WHERE o.id = $1 AND o."userId" = $2`,
          [dto.vendorOrderId ?? dto.orderId, actor.id],
        )) as { id: string; vendorOrderId: string | null; vendorId: string | null }[];
        if (!o || (dto.orderId && o.id !== dto.orderId)) throw new BadRequestException('Order not found');
        orderId = o.id;
        vendorOrderId = o.vendorOrderId;
        vendorId = o.vendorId;
      } else if (dto.vendorOrderId) {
        const [vo] = (await this.dataSource.query(`SELECT "orderId", "vendorId" FROM vendor_orders WHERE id = $1`, [
          dto.vendorOrderId,
        ])) as { orderId: string; vendorId: string }[];
        if (vo?.vendorId !== as.vendorId) throw new BadRequestException('Order not found');
        orderId = vo.orderId;
        vendorOrderId = dto.vendorOrderId;
      }
    }
    // Too many open tickets from one account is usually spam.
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM support_tickets WHERE "createdById" = $1 AND status IN ('open', 'in_progress', 'waiting')`,
      [actor.id],
    )) as { n: number }[];
    if (n >= 10) throw new BadRequestException('You have 10 open tickets. Please wait for a reply on those first.');

    const number = `TK-${new Date().toISOString().slice(2, 10).replace(/-/g, '')}-${randomUUID().slice(0, 5).toUpperCase()}`;
    const priority = dto.category === 'complaint' || dto.category === 'payment' ? 'high' : 'normal';
    const t = await this.dataSource.transaction(async (m) => {
      const [row] = (await m.query(
        `INSERT INTO support_tickets (number, "createdById", "requesterRole", "customerId", "vendorId", "orderId", "vendorOrderId", category, subject, priority, "sellerCanReply")
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING id`,
        [
          number,
          actor.id,
          as.kind === 'customer' ? 'customer' : 'vendor',
          as.kind === 'customer' ? actor.id : null,
          vendorId,
          orderId,
          vendorOrderId,
          dto.category,
          dto.subject,
          priority,
          as.kind === 'customer' && !!vendorId,
        ],
      )) as { id: string }[];
      await m.query(
        `INSERT INTO ticket_messages ("ticketId", "authorId", "authorRole", body) VALUES ($1, $2, $3, $4)`,
        [row.id, actor.id, as.kind, dto.message],
      );
      return row;
    });
    void this.notifications.toStaff({
      type: 'support.new',
      title: `New ticket ${number}`,
      body: dto.subject,
      link: `/support?id=${t.id}`,
    });
    if (as.kind === 'customer' && vendorId) {
      void this.notifications.toVendor(vendorId, {
        type: 'support.new',
        title: `A customer needs help: ${number}`,
        body: dto.subject,
        link: `/support?id=${t.id}`,
      });
    }
    return this.get(t.id, as.kind === 'customer' ? { kind: 'customer', userId: actor.id } : as);
  }

  async list(q: TicketQueryDto, viewer: Viewer, staffId?: string) {
    const where = ['1=1'];
    const params: unknown[] = [];
    const add = (sql: string, v: unknown) => {
      params.push(v);
      where.push(sql.replaceAll('?', `$${params.length}`));
    };
    if (viewer.kind === 'customer') add(`t."customerId" = ?`, viewer.userId);
    if (viewer.kind === 'seller')
      add(`t."vendorId" = ? AND (t."requesterRole" = 'vendor' OR t."sellerCanReply")`, viewer.vendorId);
    if (q.status === 'active') where.push(`t.status IN ('open', 'in_progress', 'waiting')`);
    else if (q.status) add(`t.status = ?`, q.status);
    if (q.category) add(`t.category = ?`, q.category);
    if (q.priority) add(`t.priority = ?`, q.priority);
    if (q.from) add(`t."requesterRole" = ?`, q.from);
    if (viewer.kind === 'staff' && q.assigned === 'none') where.push(`t."assignedToId" IS NULL`);
    else if (viewer.kind === 'staff' && q.assigned === 'me' && staffId) add(`t."assignedToId" = ?`, staffId);
    else if (viewer.kind === 'staff' && q.assigned && /^[0-9a-f-]{36}$/i.test(q.assigned))
      add(`t."assignedToId" = ?::uuid`, q.assigned);
    if (q.search) add(`(t.subject ILIKE ? OR t.number ILIKE ? OR o."orderNumber" ILIKE ?)`, `%${q.search}%`);
    const base = `FROM support_tickets t LEFT JOIN orders o ON o.id = t."orderId" LEFT JOIN vendors v ON v.id = t."vendorId"
                  LEFT JOIN users a ON a.id = t."assignedToId" WHERE ${where.join(' AND ')}`;
    const [{ total }] = (await this.dataSource.query(`SELECT COUNT(*)::int AS total ${base}`, params)) as {
      total: number;
    }[];
    const staff = viewer.kind === 'staff';
    const items = await this.dataSource.query(
      `SELECT t.id, t.number, t.category, t.subject, t.status, t.priority, t."requesterRole", t."lastMessageAt", t."createdAt",
              t.locked, t."sellerCanReply", o."orderNumber", v."storeName"${staff ? `, a.email AS "assignedTo", t."assignedToId", t."firstResponseAt"` : ''},
              (SELECT m."authorRole" FROM ticket_messages m WHERE m."ticketId" = t.id ${staff ? '' : 'AND NOT m.internal'} ORDER BY m."createdAt" DESC LIMIT 1) AS "lastAuthor"
         ${base}
        ORDER BY (t.status IN ('open', 'in_progress', 'waiting')) DESC,
                 ${staff ? `CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,` : ''} t."lastMessageAt" DESC
        LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    );
    return paginate(items as unknown[], total, q);
  }

  async get(id: string, viewer: Viewer) {
    const t = await this.row(id);
    if (!this.canSee(t, viewer)) throw new NotFoundException('Ticket not found');
    const staff = viewer.kind === 'staff';
    const [[detail], messages] = await Promise.all([
      this.dataSource.query(
        `SELECT t.*, o."orderNumber", vo."vendorOrderNumber", v."storeName"${staff ? `, c.email AS "customerEmail", c."firstName" AS "customerName", a.email AS "assignedTo"` : ''}
           FROM support_tickets t LEFT JOIN orders o ON o.id = t."orderId" LEFT JOIN vendor_orders vo ON vo.id = t."vendorOrderId"
           LEFT JOIN vendors v ON v.id = t."vendorId" LEFT JOIN users c ON c.id = t."customerId" LEFT JOIN users a ON a.id = t."assignedToId"
          WHERE t.id = $1`,
        [id],
      ) as Promise<Record<string, unknown>[]>,
      this.dataSource.query(
        `SELECT m.id, m."authorRole", m.body, m.internal, m."createdAt"${staff ? `, u.email AS "authorEmail"` : ''},
                (m."authorId" = $2::uuid) AS mine
           FROM ticket_messages m LEFT JOIN users u ON u.id = m."authorId"
          WHERE m."ticketId" = $1 ${staff ? '' : 'AND NOT m.internal'} ORDER BY m."createdAt"`,
        [id, viewer.kind === 'customer' ? viewer.userId : null],
      ),
    ]);
    if (!staff) {
      delete detail.createdById;
      delete detail.assignedToId;
      delete detail.customerId;
    }
    return { ...detail, messages };
  }

  async reply(actor: AuthUser, id: string, dto: TicketReplyDto, viewer: Viewer) {
    const t = await this.row(id);
    if (!this.canSee(t, viewer)) throw new NotFoundException('Ticket not found');
    const author: Author = viewer.kind;
    if (author !== 'staff') {
      if (t.locked) throw new ForbiddenException('This conversation is closed for replies. Our team will contact you.');
      if (t.status === 'closed') throw new BadRequestException('This ticket is closed. Please open a new one.');
      if (dto.internal) throw new ForbiddenException('Not allowed');
    }
    const internal = author === 'staff' && !!dto.internal;
    await this.dataSource.transaction(async (m) => {
      await m.query(
        `INSERT INTO ticket_messages ("ticketId", "authorId", "authorRole", body, internal) VALUES ($1, $2, $3, $4, $5)`,
        [id, actor.id, author, dto.body, internal],
      );
      if (internal) return;
      // Staff answer → waiting for the requester; requester writes → back in the queue.
      const status: TicketStatus =
        author === 'staff'
          ? t.status === 'resolved'
            ? 'resolved'
            : 'waiting'
          : t.status === 'in_progress'
            ? 'in_progress'
            : 'open';
      await m.query(
        `UPDATE support_tickets SET status = $2, "lastMessageAt" = now(), "updatedAt" = now(), "resolvedAt" = NULL,
                "firstResponseAt" = CASE WHEN $3 AND "firstResponseAt" IS NULL THEN now() ELSE "firstResponseAt" END,
                "assignedToId" = CASE WHEN $3 AND "assignedToId" IS NULL THEN $4::uuid ELSE "assignedToId" END
          WHERE id = $1`,
        [id, status, author !== 'customer' && !(author === 'seller' && t.requesterRole === 'vendor'), actor.id],
      );
    });
    if (!internal) this.notifyReply(t, author, dto.body);
    return this.get(id, viewer);
  }

  private notifyReply(t: TicketRow, author: Author, body: string) {
    const msg = { type: 'support.reply', title: `New reply on ${t.number}`, body: body.slice(0, 140) };
    if (author !== 'customer' && t.customerId)
      void this.notifications.toUser(t.customerId, { ...msg, link: `/my-profile/support?id=${t.id}` });
    if (author !== 'seller' && t.vendorId && (t.requesterRole === 'vendor' || t.sellerCanReply))
      void this.notifications.toVendor(t.vendorId, { ...msg, link: `/support?id=${t.id}` });
    if (author !== 'staff') {
      const staffMsg = { ...msg, link: `/support?id=${t.id}` };
      void (t.assignedToId
        ? this.notifications.toUser(t.assignedToId, staffMsg)
        : this.notifications.toStaff(staffMsg));
    }
  }

  async close(id: string, viewer: Viewer, actor: AuthUser) {
    const t = await this.row(id);
    if (!this.canSee(t, viewer) || (viewer.kind === 'seller' && t.requesterRole !== 'vendor'))
      throw new NotFoundException('Ticket not found');
    if (t.status === 'closed') return this.get(id, viewer);
    await this.dataSource.query(
      `UPDATE support_tickets SET status = 'closed', "resolvedAt" = COALESCE("resolvedAt", now()), "updatedAt" = now() WHERE id = $1`,
      [id],
    );
    await this.dataSource.query(
      `INSERT INTO ticket_messages ("ticketId", "authorId", "authorRole", body, internal) VALUES ($1, $2, $3, $4, true)`,
      [id, actor.id, viewer.kind, 'Closed by the requester'],
    );
    return this.get(id, viewer);
  }

  async update(actor: AuthUser, id: string, dto: UpdateTicketDto, req: Request) {
    const t = await this.row(id);
    const set: string[] = [];
    const params: unknown[] = [id];
    const put = (col: string, v: unknown) => {
      params.push(v);
      set.push(`"${col}" = $${params.length}`);
    };
    if (dto.status && dto.status !== t.status) {
      put('status', dto.status);
      if (dto.status === 'resolved' || dto.status === 'closed')
        set.push(`"resolvedAt" = COALESCE("resolvedAt", now())`);
      else set.push(`"resolvedAt" = NULL`);
    }
    if (dto.priority) put('priority', dto.priority);
    if (dto.assignedToId !== undefined) {
      if (dto.assignedToId) {
        const [s] = (await this.dataSource.query(`SELECT 1 FROM users WHERE id = $1 AND role = ANY($2)`, [
          dto.assignedToId,
          STAFF_ROLES,
        ])) as unknown[];
        if (!s) throw new BadRequestException('Assign to a staff member');
      }
      put('assignedToId', dto.assignedToId);
    }
    if (dto.sellerCanReply !== undefined) {
      if (dto.sellerCanReply && !t.vendorId) throw new BadRequestException('This ticket is not about a seller');
      put('sellerCanReply', dto.sellerCanReply);
    }
    if (dto.locked !== undefined) put('locked', dto.locked);
    if (!set.length) return this.get(id, { kind: 'staff' });
    await this.dataSource.query(
      `UPDATE support_tickets SET ${set.join(', ')}, "updatedAt" = now() WHERE id = $1`,
      params,
    );
    const changes = Object.entries(dto)
      .filter(([k, v]) => k !== 'note' && v !== undefined)
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(', ');
    await this.dataSource.query(
      `INSERT INTO ticket_messages ("ticketId", "authorId", "authorRole", body, internal) VALUES ($1, $2, 'staff', $3, true)`,
      [id, actor.id, `${changes}${dto.note ? ` — ${dto.note}` : ''}`.slice(0, 4000)],
    );
    if (dto.status === 'resolved' && t.customerId)
      void this.notifications.toUser(t.customerId, {
        type: 'support.resolved',
        title: `Ticket ${t.number} is resolved`,
        body: 'Reply within 7 days if you still need help.',
        link: `/my-profile/support?id=${t.id}`,
      });
    if (dto.assignedToId && dto.assignedToId !== actor.id)
      void this.notifications.toUser(dto.assignedToId, {
        type: 'support.assigned',
        title: `Ticket ${t.number} assigned to you`,
        body: t.subject,
        link: `/support?id=${t.id}`,
      });
    this.audit.record({
      action: 'support.ticket_updated',
      entityType: 'support_ticket',
      entityId: id,
      metadata: { ...dto },
      req,
    });
    return this.get(id, { kind: 'staff' });
  }

  /** Daily: resolved tickets nobody answered for 7 days are closed. */
  @Cron(CronExpression.EVERY_DAY_AT_4AM, { name: 'support-autoclose' })
  async autoClose(): Promise<number> {
    const r = (await this.dataSource.query(
      `UPDATE support_tickets SET status = 'closed', "updatedAt" = now()
        WHERE status = 'resolved' AND "resolvedAt" < now() - interval '7 days' RETURNING id`,
    )) as [unknown[], number];
    return r[0]?.length ?? 0;
  }

  async counts() {
    const [c] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE status IN ('open', 'in_progress'))::int AS open,
              COUNT(*) FILTER (WHERE status IN ('open', 'in_progress') AND "assignedToId" IS NULL)::int AS unassigned,
              COUNT(*) FILTER (WHERE status IN ('open', 'in_progress') AND priority IN ('high', 'urgent'))::int AS urgent,
              COUNT(*) FILTER (WHERE status = 'open' AND "firstResponseAt" IS NULL AND "createdAt" < now() - interval '24 hours')::int AS overdue
         FROM support_tickets`,
    )) as { open: number; unassigned: number; urgent: number; overdue: number }[];
    return c;
  }
}

// ============================================================================================

const uuid = new ParseUUIDPipe({ version: '4' });

@ApiTags('support')
@Roles(Role.CUSTOMER)
@Controller('support/tickets')
export class CustomerSupportController {
  constructor(private readonly tickets: SupportTicketsService) {}

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() q: TicketQueryDto) {
    return this.tickets.list(q, { kind: 'customer', userId: user.id });
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.tickets.get(id, { kind: 'customer', userId: user.id });
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Post()
  create(@CurrentUser() user: AuthUser, @Body() dto: CreateTicketDto) {
    return this.tickets.create(user, dto, { kind: 'customer' });
  }

  @Throttle({ default: { limit: 60, ttl: 60 * 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post(':id/reply')
  reply(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: TicketReplyDto) {
    return this.tickets.reply(user, id, dto, { kind: 'customer', userId: user.id });
  }

  @HttpCode(HttpStatus.OK)
  @Post(':id/close')
  close(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.tickets.close(id, { kind: 'customer', userId: user.id }, user);
  }
}

@ApiTags('vendor / support')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Controller('vendor/support')
export class VendorSupportController {
  constructor(private readonly tickets: SupportTicketsService) {}

  @Can('store.support')
  @Get()
  list(@CurrentVendor() vendor: VendorContext, @Query() q: TicketQueryDto) {
    return this.tickets.list(q, { kind: 'seller', vendorId: vendor.id });
  }

  @Can('store.support')
  @Get(':id')
  get(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string) {
    return this.tickets.get(id, { kind: 'seller', vendorId: vendor.id });
  }

  @Throttle({ default: { limit: 20, ttl: 60 * 60_000 } })
  @Can('store.support')
  @Post()
  create(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Body() dto: CreateTicketDto) {
    return this.tickets.create(user, dto, { kind: 'seller', vendorId: vendor.id });
  }

  @Throttle({ default: { limit: 120, ttl: 60 * 60_000 } })
  @Can('store.support')
  @HttpCode(HttpStatus.OK)
  @Post(':id/reply')
  reply(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: TicketReplyDto,
  ) {
    return this.tickets.reply(user, id, dto, { kind: 'seller', vendorId: vendor.id });
  }

  @Can('store.support')
  @HttpCode(HttpStatus.OK)
  @Post(':id/close')
  close(@CurrentVendor() vendor: VendorContext, @CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.tickets.close(id, { kind: 'seller', vendorId: vendor.id }, user);
  }
}

@ApiTags('admin / support')
@Roles(...STAFF_ROLES)
@Controller('admin/support')
export class AdminSupportController {
  constructor(private readonly tickets: SupportTicketsService) {}

  @Can('support.manage')
  @Get()
  list(@CurrentUser() user: AuthUser, @Query() q: TicketQueryDto) {
    return this.tickets.list(q, { kind: 'staff' }, user.id);
  }

  @Can('support.manage')
  @Get(':id')
  get(@Param('id', uuid) id: string) {
    return this.tickets.get(id, { kind: 'staff' });
  }

  @Can('support.manage')
  @HttpCode(HttpStatus.OK)
  @Post(':id/reply')
  reply(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: TicketReplyDto) {
    return this.tickets.reply(user, id, dto, { kind: 'staff' });
  }

  @Can('support.manage')
  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', uuid) id: string,
    @Body() dto: UpdateTicketDto,
    @Req() req: Request,
  ) {
    return this.tickets.update(user, id, dto, req);
  }
}

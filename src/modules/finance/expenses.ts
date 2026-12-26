import { BadRequestException, Body, Controller, Get, Injectable, NotFoundException, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { IsDateString, IsIn, IsInt, IsOptional, IsString, Length, Max, MaxLength, Min } from 'class-validator';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, Roles } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';

export const EXPENSE_CATEGORIES = {
  marketing: 'Marketing & ads',
  salaries: 'Salaries & contractors',
  hosting: 'Hosting & infrastructure',
  software: 'Software & AI',
  logistics: 'Logistics not charged to sellers',
  customer_support: 'Customer support',
  rent: 'Rent & office',
  professional: 'Legal, audit & professional fees',
  other: 'Other',
} as const;
type ExpenseCategory = keyof typeof EXPENSE_CATEGORIES;
const CATEGORY_KEYS = Object.keys(EXPENSE_CATEGORIES) as ExpenseCategory[];

const num = (v: unknown) => Number(v ?? 0);

/** Net profit from the marketplace's point of view. Money in paise; positive = income, negative = cost. */
export function profitAndLoss(x: {
  commission: number;
  platformDiscounts: number;
  gatewayFees: number;
  sellerCompensation: number;
  penaltiesCollected: number;
  operatingExpenses: number;
  /** Sponsored-product spend charged to sellers (ledger `advertising`). */
  advertisingRevenue?: number;
}) {
  const advertisingRevenue = x.advertisingRevenue ?? 0;
  const netRevenue = x.commission - x.platformDiscounts + advertisingRevenue;
  const contribution = netRevenue - x.gatewayFees - x.sellerCompensation + x.penaltiesCollected;
  const netProfit = contribution - x.operatingExpenses;
  const income = x.commission + advertisingRevenue;
  return {
    ...x,
    advertisingRevenue,
    netRevenue,
    contribution,
    netProfit,
    marginPercent: income > 0 ? Math.round((netProfit / income) * 1000) / 10 : null,
  };
}

// ---------- DTOs ----------

export class ExpenseDto {
  @ApiProperty({ enum: CATEGORY_KEYS }) @IsIn(CATEGORY_KEYS) category: ExpenseCategory;
  @ApiProperty() @trim() @IsString() @Length(3, 300) description: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) payee?: string;
  @ApiPropertyOptional({ description: 'Invoice or payment reference' }) @IsOptional() @trim() @IsString() @MaxLength(120) reference?: string;
  @ApiProperty({ description: 'Paise, excluding GST' }) @IsInt() @Min(1) @Max(100_000_000_000) amount: number;
  @ApiPropertyOptional({ description: 'GST on the invoice, paise (input credit; not a cost)' }) @IsOptional() @IsInt() @Min(0) @Max(100_000_000_000) gstAmount?: number;
  @ApiProperty({ example: '2026-11-01' }) @IsDateString({ strict: true }) incurredOn: string;
}

class ExpenseQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional() @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() to?: string;
  @ApiPropertyOptional({ enum: CATEGORY_KEYS }) @IsOptional() @IsIn(CATEGORY_KEYS) category?: ExpenseCategory;
}

class PnlQueryDto {
  @ApiProperty() @IsDateString() from: string;
  @ApiProperty() @IsDateString() to: string;
}

class DeleteExpenseDto {
  @ApiProperty() @trim() @IsString() @Length(3, 300) reason: string;
}

// ---------- service ----------

@Injectable()
export class ExpensesService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async list(q: ExpenseQueryDto) {
    const where = ['"deletedAt" IS NULL'];
    const params: unknown[] = [];
    if (q.from) where.push(`"incurredOn" >= $${params.push(q.from.slice(0, 10))}`);
    if (q.to) where.push(`"incurredOn" < $${params.push(q.to.slice(0, 10))}`);
    if (q.category) where.push(`category = $${params.push(q.category)}`);
    const sql = `FROM operating_expenses WHERE ${where.join(' AND ')}`;
    const [{ total, sum }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total, COALESCE(SUM(amount), 0)::bigint AS sum ${sql}`,
      params,
    )) as { total: number; sum: string }[];
    const items = (await this.dataSource.query(
      `SELECT id, category, description, payee, reference, amount::bigint AS amount, "gstAmount"::bigint AS "gstAmount",
              to_char("incurredOn", 'YYYY-MM-DD') AS "incurredOn", "createdAt"
       ${sql} ORDER BY "incurredOn" DESC, "createdAt" DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, q.limit, (q.page - 1) * q.limit],
    )) as Record<string, unknown>[];
    return {
      items: items.map((r) => ({ ...r, amount: num(r.amount), gstAmount: num(r.gstAmount) })),
      total,
      page: q.page,
      limit: q.limit,
      sum: num(sum),
      categories: EXPENSE_CATEGORIES,
    };
  }

  async create(actor: AuthUser, dto: ExpenseDto) {
    if (Date.parse(dto.incurredOn) > Date.now() + 86_400_000) throw new BadRequestException("An expense can't be dated in the future");
    const [row] = (await this.dataSource.query(
      `INSERT INTO operating_expenses (category, description, payee, reference, amount, "gstAmount", "incurredOn", "createdById")
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [dto.category, dto.description, dto.payee ?? null, dto.reference ?? null, dto.amount, dto.gstAmount ?? 0, dto.incurredOn.slice(0, 10), actor.id],
    )) as { id: string }[];
    this.audit.record({ action: 'finance.expense_created', entityType: 'operating_expense', entityId: row!.id, metadata: { by: actor.id, category: dto.category, amount: dto.amount } });
    return { id: row!.id };
  }

  /** Soft delete with a reason: expenses feed reported profit, so the record stays for audit. */
  async remove(actor: AuthUser, id: string, reason: string) {
    const rows = (await this.dataSource.query(
      `WITH u AS (UPDATE operating_expenses SET "deletedAt" = now(), "deletedById" = $2
                  WHERE id = $1 AND "deletedAt" IS NULL RETURNING id) SELECT id FROM u`,
      [id, actor.id],
    )) as { id: string }[];
    const changed = rows.length;
    if (!changed) throw new NotFoundException('Expense not found');
    this.audit.record({ action: 'finance.expense_deleted', entityType: 'operating_expense', entityId: id, metadata: { by: actor.id, reason } });
    return { ok: true };
  }

  async pnl(fromIso: string, toIso: string) {
    const from = new Date(fromIso);
    const to = new Date(toIso);
    if (!(from < to)) throw new BadRequestException('"from" must be before "to"');
    const p = [from, to];
    const [[delivered], [fees], [ledger], [opex], byCategory] = (await Promise.all([
      this.dataSource.query(
        `SELECT COALESCE(SUM("commissionAmount"),0) AS commission, COALESCE(SUM("platformDiscount"),0) AS discounts
           FROM vendor_orders WHERE status='delivered' AND "deliveredAt" >= $1 AND "deliveredAt" < $2`,
        p,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(COALESCE(fee,0) + COALESCE("feeTax",0)),0) AS fees FROM payments
          WHERE status='captured' AND "capturedAt" >= $1 AND "capturedAt" < $2`,
        p,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(ABS(amount)) FILTER (WHERE type='compensation'),0) AS compensation,
                COALESCE(SUM(ABS(amount)) FILTER (WHERE type='penalty'),0) AS penalties,
                COALESCE(SUM(ABS(amount)) FILTER (WHERE type='advertising'),0) AS advertising
           FROM vendor_ledger_entries WHERE "createdAt" >= $1 AND "createdAt" < $2`,
        p,
      ),
      this.dataSource.query(
        `SELECT COALESCE(SUM(amount),0) AS amount, COALESCE(SUM("gstAmount"),0) AS gst FROM operating_expenses
          WHERE "deletedAt" IS NULL AND "incurredOn" >= $1::date AND "incurredOn" < $2::date`,
        p,
      ),
      this.dataSource.query(
        `SELECT category, COALESCE(SUM(amount),0)::bigint AS amount FROM operating_expenses
          WHERE "deletedAt" IS NULL AND "incurredOn" >= $1::date AND "incurredOn" < $2::date GROUP BY category ORDER BY 2 DESC`,
        p,
      ),
    ])) as Record<string, unknown>[][];
    return {
      period: { from, to },
      ...profitAndLoss({
        commission: num(delivered?.commission),
        platformDiscounts: num(delivered?.discounts),
        gatewayFees: num(fees?.fees),
        sellerCompensation: num(ledger?.compensation),
        penaltiesCollected: num(ledger?.penalties),
        advertisingRevenue: num(ledger?.advertising),
        operatingExpenses: num(opex?.amount),
      }),
      expenseGst: num(opex?.gst),
      expensesByCategory: (byCategory ?? []).map((r) => ({ category: r.category as string, amount: num(r.amount) })),
      categories: EXPENSE_CATEGORIES,
    };
  }
}

// ---------- API ----------

@ApiTags('admin / finance')
@Roles(...STAFF_ROLES)
@Controller('admin/finance')
export class ExpensesController {
  constructor(private readonly expenses: ExpensesService) {}

  @Can('finance.view')
  @Get('pnl')
  pnl(@Query() q: PnlQueryDto) {
    return this.expenses.pnl(q.from, q.to);
  }

  @Can('finance.view')
  @Get('expenses')
  list(@Query() q: ExpenseQueryDto) {
    return this.expenses.list(q);
  }

  @Can('adjustments.manage')
  @Post('expenses')
  create(@CurrentUser() user: AuthUser, @Body() dto: ExpenseDto) {
    return this.expenses.create(user, dto);
  }

  @Can('adjustments.manage')
  @Post('expenses/:id/delete')
  remove(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() dto: DeleteExpenseDto) {
    return this.expenses.remove(user, id, dto.reason);
  }
}


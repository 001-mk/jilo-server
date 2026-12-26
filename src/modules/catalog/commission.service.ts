import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, type EntityManager } from 'typeorm';
import {
  customerPrice,
  resolveRule,
  type CommissionMode,
  type CommissionRule,
  type CommissionScope,
  type CommissionSnapshot,
  type CommissionType,
} from '../../common/commission.js';
import { AuditService } from '../audit/audit.service.js';

export interface RuleInput {
  scope: CommissionScope;
  scopeId?: string | null;
  mode: CommissionMode;
  type: CommissionType;
  rate: number;
  fixedAmount: number;
  isActive: boolean;
  note?: string;
}

interface VariantRow {
  id: string;
  productId: string;
  vendorId: string;
  categoryId: string;
  parentId: string | null;
  price: number;
  vendorPrice: number;
  compareAtPrice: number | null;
}

const CACHE_MS = 30_000;

/**
 * Commission & markup rules (product > vendor > category > global) and the prices they produce.
 * Variants store what the seller asked for (vendorPrice) and what customers pay (price); price is
 * always computed here, so a rule change re-prices every affected product.
 */
@Injectable()
export class CommissionService {
  private readonly logger = new Logger(CommissionService.name);
  private cache: { at: number; rules: CommissionRule[] } | null = null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async rules(manager: EntityManager = this.dataSource.manager): Promise<CommissionRule[]> {
    if (this.cache && Date.now() - this.cache.at < CACHE_MS && manager === this.dataSource.manager)
      return this.cache.rules;
    const rows = (await manager.query(
      `SELECT id, scope, "scopeId", mode, type, rate::float AS rate, "fixedAmount"::bigint AS "fixedAmount", "isActive" FROM commission_rules`,
    )) as CommissionRule[];
    const rules = rows.map((r) => ({ ...r, rate: Number(r.rate), fixedAmount: Number(r.fixedAmount) }));
    if (manager === this.dataSource.manager) this.cache = { at: Date.now(), rules };
    return rules;
  }

  private async categoryChain(categoryId: string, manager: EntityManager = this.dataSource.manager): Promise<string[]> {
    const [row] = (await manager.query(`SELECT "parentId" FROM categories WHERE id = $1`, [categoryId])) as {
      parentId: string | null;
    }[];
    return row?.parentId ? [categoryId, row.parentId] : [categoryId];
  }

  /** The rule for one product (productId is null while it's being created). */
  async ruleFor(
    ctx: { productId?: string | null; vendorId: string; categoryId: string | null },
    manager?: EntityManager,
  ): Promise<CommissionSnapshot> {
    const [rules, chain] = await Promise.all([
      this.rules(manager),
      ctx.categoryId ? this.categoryChain(ctx.categoryId, manager) : Promise.resolve([] as string[]),
    ]);
    return resolveRule(rules, { productId: ctx.productId, vendorId: ctx.vendorId, categoryIds: chain });
  }

  /** Rules for many products at once (checkout). */
  async rulesForProducts(products: { id: string; vendorId: string; categoryId: string }[], manager?: EntityManager) {
    const rules = await this.rules(manager);
    const catIds = [...new Set(products.map((p) => p.categoryId))];
    const parents = catIds.length
      ? ((await (manager ?? this.dataSource.manager).query(`SELECT id, "parentId" FROM categories WHERE id = ANY($1)`, [
          catIds,
        ])) as { id: string; parentId: string | null }[])
      : [];
    const parentOf = new Map(parents.map((c) => [c.id, c.parentId]));
    return new Map(
      products.map((p) => {
        const parent = parentOf.get(p.categoryId);
        return [
          p.id,
          resolveRule(rules, {
            productId: p.id,
            vendorId: p.vendorId,
            categoryIds: parent ? [p.categoryId, parent] : [p.categoryId],
          }),
        ];
      }),
    );
  }

  // ---------------- re-pricing ----------------

  private async variantRows(where = '', params: unknown[] = []): Promise<VariantRow[]> {
    const rows = (await this.dataSource.query(
      `SELECT pv.id, pv."productId", p."vendorId", p."categoryId", c."parentId", pv.price::bigint AS price, pv."vendorPrice"::bigint AS "vendorPrice", pv."compareAtPrice"::bigint AS "compareAtPrice"
         FROM product_variants pv JOIN products p ON p.id = pv."productId" JOIN categories c ON c.id = p."categoryId"
        WHERE p.status <> 'archived' ${where}`,
      params,
    )) as Record<string, string | null>[];
    return rows.map((r) => ({
      id: r.id!,
      productId: r.productId!,
      vendorId: r.vendorId!,
      categoryId: r.categoryId!,
      parentId: r.parentId,
      price: Number(r.price),
      vendorPrice: Number(r.vendorPrice),
      compareAtPrice: r.compareAtPrice === null ? null : Number(r.compareAtPrice),
    }));
  }

  /** What prices would become under `rules` (no writes). */
  private plan(rows: VariantRow[], rules: CommissionRule[]) {
    return rows
      .map((v) => {
        const rule = resolveRule(rules, {
          productId: v.productId,
          vendorId: v.vendorId,
          categoryIds: v.parentId ? [v.categoryId, v.parentId] : [v.categoryId],
        });
        return {
          ...v,
          next: customerPrice(v.vendorPrice, rule, v.compareAtPrice),
          cappedAtMrp:
            rule.mode === 'markup' &&
            v.compareAtPrice !== null &&
            customerPrice(v.vendorPrice, rule, null) > v.compareAtPrice,
        };
      })
      .filter((v) => v.next !== v.price);
  }

  /** Dry run for the admin UI: how many listings a rule change would re-price, with a sample. */
  async preview(draft: RuleInput & { id?: string }) {
    const current = await this.rules();
    const others = current.filter(
      (r) => r.id !== draft.id && !(r.scope === draft.scope && (r.scopeId ?? null) === (draft.scopeId ?? null)),
    );
    const rules = [...others, { ...draft, id: draft.id ?? 'draft', scopeId: draft.scopeId ?? null }];
    const changes = this.plan(await this.variantRows(), rules);
    const sample = changes.slice(0, 8).map((c) => c.id);
    const names = sample.length
      ? ((await this.dataSource.query(
          `SELECT pv.id, p.name, pv.title FROM product_variants pv JOIN products p ON p.id = pv."productId" WHERE pv.id = ANY($1)`,
          [sample],
        )) as { id: string; name: string; title: string }[])
      : [];
    return {
      variants: changes.length,
      products: new Set(changes.map((c) => c.productId)).size,
      cappedAtMrp: changes.filter((c) => c.cappedAtMrp).length,
      sample: changes.slice(0, 8).map((c) => ({
        name: names.find((n) => n.id === c.id)?.name ?? '',
        variant: names.find((n) => n.id === c.id)?.title ?? '',
        from: c.price,
        to: c.next,
      })),
    };
  }

  /** Apply the current rules to every listing (after a rule change). Returns how many variants changed. */
  async reprice(productIds?: string[]): Promise<number> {
    this.cache = null;
    const rows = productIds ? await this.variantRows('AND p.id = ANY($1)', [productIds]) : await this.variantRows();
    const changes = this.plan(rows, await this.rules());
    if (!changes.length) return 0;
    await this.dataSource.transaction(async (m) => {
      for (let i = 0; i < changes.length; i += 500) {
        const chunk = changes.slice(i, i + 500);
        await m.query(
          `UPDATE product_variants pv SET price = x.price FROM (SELECT unnest($1::uuid[]) AS id, unnest($2::bigint[]) AS price) x WHERE pv.id = x.id`,
          [chunk.map((c) => c.id), chunk.map((c) => c.next)],
        );
      }
      await m.query(
        `UPDATE products p SET "minPrice" = COALESCE((SELECT MIN(price) FROM product_variants pv WHERE pv."productId" = p.id AND pv."isActive"), 0) WHERE p.id = ANY($1)`,
        [[...new Set(changes.map((c) => c.productId))]],
      );
    });
    this.logger.log(`Re-priced ${changes.length} variants after a commission rule change`);
    return changes.length;
  }

  // ---------------- rule management ----------------

  list() {
    return this.dataSource
      .query(
        `SELECT r.id, r.scope, r."scopeId", r.mode, r.type, r.rate::float AS rate, r."fixedAmount"::bigint AS "fixedAmount", r."isActive", r.note, r."updatedAt",
              COALESCE(c.name, v."storeName", p.name) AS "scopeName"
         FROM commission_rules r
         LEFT JOIN categories c ON r.scope = 'category' AND c.id = r."scopeId"
         LEFT JOIN vendors v ON r.scope = 'vendor' AND v.id = r."scopeId"
         LEFT JOIN products p ON r.scope = 'product' AND p.id = r."scopeId"
        ORDER BY array_position(ARRAY['global','category','vendor','product'], r.scope), "scopeName"`,
      )
      .then((rows: Record<string, unknown>[]) => rows.map((r) => ({ ...r, fixedAmount: Number(r.fixedAmount) })));
  }

  private validate(input: RuleInput) {
    if (input.scope === 'global' && input.scopeId) throw new BadRequestException('The global rule has no target');
    if (input.scope !== 'global' && !input.scopeId) throw new BadRequestException('Choose what this rule applies to');
    if (input.type !== 'fixed' && !(input.rate >= 0 && input.rate <= 100))
      throw new BadRequestException('Percentage must be between 0 and 100');
    if (input.type !== 'percentage' && !(input.fixedAmount >= 0))
      throw new BadRequestException('Fixed amount must be 0 or more');
    if (input.scope === 'global' && !input.isActive)
      throw new BadRequestException('The global rule is the fallback and must stay active');
  }

  /** Create or replace the rule for a scope (one rule per product / vendor / category, one global). */
  async save(input: RuleInput, req: Request) {
    this.validate(input);
    const scopeId = input.scope === 'global' ? null : input.scopeId!;
    const [row] = (await this.dataSource.query(
      `INSERT INTO commission_rules (scope, "scopeId", mode, type, rate, "fixedAmount", "isActive", note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (scope, (COALESCE("scopeId", '00000000-0000-0000-0000-000000000000'::uuid)))
       DO UPDATE SET mode = $3, type = $4, rate = $5, "fixedAmount" = $6, "isActive" = $7, note = $8, "updatedAt" = now()
       RETURNING id`,
      [
        input.scope,
        scopeId,
        input.mode,
        input.type,
        input.type === 'fixed' ? 0 : input.rate,
        input.type === 'percentage' ? 0 : Math.round(input.fixedAmount),
        input.isActive,
        input.note?.slice(0, 200) ?? '',
      ],
    )) as { id: string }[];
    // Keep the seller's displayed rate in step for plain percentage commission.
    if (input.scope === 'vendor' && input.mode === 'commission' && input.type === 'percentage') {
      await this.dataSource.query(`UPDATE vendors SET "commissionRate" = $2 WHERE id = $1`, [scopeId, input.rate]);
    }
    const repriced = await this.reprice();
    this.audit.record({
      action: 'commission.rule_saved',
      entityType: 'commission_rule',
      entityId: row!.id,
      metadata: { ...input, repriced },
      req,
    });
    return { id: row!.id, repriced };
  }

  async remove(id: string, req: Request) {
    const [rule] = (await this.dataSource.query(`SELECT scope FROM commission_rules WHERE id = $1`, [id])) as {
      scope: CommissionScope;
    }[];
    if (!rule) throw new NotFoundException('Rule not found');
    if (rule.scope === 'global') throw new BadRequestException('The global rule can be changed but not deleted');
    await this.dataSource.query(`DELETE FROM commission_rules WHERE id = $1`, [id]);
    const repriced = await this.reprice();
    this.audit.record({
      action: 'commission.rule_deleted',
      entityType: 'commission_rule',
      entityId: id,
      metadata: { repriced },
      req,
    });
    return { repriced };
  }
}

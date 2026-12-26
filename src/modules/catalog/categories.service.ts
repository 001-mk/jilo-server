import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { uniqueSlug } from '../../common/utils/text.util.js';
import { CacheService } from '../infra/cache.service.js';
import { StorageService } from '../uploads/storage.service.js';
import type { CreateCategoryDto, UpdateCategoryDto } from './dto/catalog.dto.js';
import { Category } from './entities/category.entity.js';
import { Product } from './entities/product.entity.js';

const TREE_CACHE_KEY = 'categories:tree';

export interface CategoryNode {
  id: string;
  name: string;
  slug: string;
  imageUrl: string | null;
  position: number;
  children: CategoryNode[];
}

@Injectable()
export class CategoriesService {
  constructor(
    @InjectRepository(Category) private readonly categories: Repository<Category>,
    @InjectRepository(Product) private readonly products: Repository<Product>,
    private readonly storage: StorageService,
    private readonly cache: CacheService,
  ) {}

  /** Public category tree (active categories only). Cached; invalidated on every admin change. */
  tree(): Promise<CategoryNode[]> {
    return this.cache.wrap(TREE_CACHE_KEY, 600, () => this.buildTree());
  }

  private async buildTree(): Promise<CategoryNode[]> {
    const all = await this.categories.find({ where: { isActive: true }, order: { position: 'ASC', name: 'ASC' } });
    const nodes = new Map<string, CategoryNode>();
    for (const c of all) {
      nodes.set(c.id, {
        id: c.id,
        name: c.name,
        slug: c.slug,
        imageUrl: c.imageUrl,
        position: c.position,
        children: [],
      });
    }
    const roots: CategoryNode[] = [];
    for (const c of all) {
      const parent = c.parentId ? nodes.get(c.parentId) : undefined;
      (parent ? parent.children : roots).push(nodes.get(c.id)!);
    }
    return roots;
  }

  listAll() {
    return this.categories.find({ order: { position: 'ASC', name: 'ASC' } });
  }

  async create(dto: CreateCategoryDto) {
    this.storage.assertOwnUrls([dto.imageUrl]);
    if (dto.parentId) await this.assertExists(dto.parentId);
    await this.assertNameFree(dto.name, dto.parentId ?? null);
    const saved = await this.categories.save(
      this.categories.create({
        name: dto.name,
        slug: uniqueSlug(dto.name),
        parentId: dto.parentId ?? null,
        imageUrl: dto.imageUrl ?? null,
        position: dto.position ?? 0,
        isActive: dto.isActive ?? true,
        returnWindowDays: dto.returnWindowDays ?? null,
        returnWindowHours: dto.returnWindowHours ?? null,
        returnReasons: dto.returnReasons?.length ? dto.returnReasons : null,
        allowReplacement: dto.allowReplacement ?? null,
      }),
    );
    await this.cache.del(TREE_CACHE_KEY);
    return saved;
  }

  async update(id: string, dto: UpdateCategoryDto) {
    const category = await this.categories.findOneBy({ id });
    if (!category) throw new NotFoundException('Category not found');
    this.storage.assertOwnUrls([dto.imageUrl]);

    if (dto.parentId !== undefined) {
      if (dto.parentId === id) throw new BadRequestException('A category cannot be its own parent');
      if (dto.parentId) {
        await this.assertExists(dto.parentId);
        await this.assertNotDescendant(id, dto.parentId);
      }
      category.parentId = dto.parentId ?? null;
    }
    if (dto.name !== undefined && dto.name !== category.name) {
      await this.assertNameFree(dto.name, category.parentId, id);
      category.name = dto.name;
    }
    if (dto.imageUrl !== undefined) category.imageUrl = dto.imageUrl;
    if (dto.position !== undefined) category.position = dto.position;
    if (dto.isActive !== undefined) category.isActive = dto.isActive;
    if (dto.returnWindowDays !== undefined) category.returnWindowDays = dto.returnWindowDays;
    if (dto.returnWindowHours !== undefined) category.returnWindowHours = dto.returnWindowHours;
    if (dto.returnReasons !== undefined) category.returnReasons = dto.returnReasons?.length ? dto.returnReasons : null;
    if (dto.allowReplacement !== undefined) category.allowReplacement = dto.allowReplacement;
    const saved = await this.categories.save(category);
    await this.cache.del(TREE_CACHE_KEY);
    return saved;
  }

  async remove(id: string): Promise<void> {
    const [children, products] = await Promise.all([
      this.categories.countBy({ parentId: id }),
      this.products.countBy({ categoryId: id }),
    ]);
    if (children || products) {
      throw new ConflictException('Move or delete its sub-categories and products first, or deactivate it instead');
    }
    const { affected } = await this.categories.delete({ id });
    if (!affected) throw new NotFoundException('Category not found');
    await this.cache.del(TREE_CACHE_KEY);
  }

  /** The category and its direct sub-categories, for listing filters. */
  async withChildren(id: string): Promise<string[]> {
    const children = await this.categories.find({ where: { parentId: id }, select: { id: true } });
    return [id, ...children.map((c) => c.id)];
  }

  /**
   * Return policy per category id: window (hours), allowed reasons and replacement, each taken from the
   * category, else its parent, else the platform default (`defaultHours`, all reasons, replacement allowed).
   */
  async returnPolicies(
    ids: string[],
    defaultHours: number,
  ): Promise<Map<string, { hours: number; reasons: string[] | null; allowReplacement: boolean }>> {
    const unique = [...new Set(ids)];
    if (!unique.length) return new Map();
    const rows = await this.categories.find({ where: { id: In(unique) } });
    const parentIds = [...new Set(rows.map((r) => r.parentId).filter((p): p is string => Boolean(p)))];
    const parents = new Map(
      (parentIds.length ? await this.categories.find({ where: { id: In(parentIds) } }) : []).map((p) => [p.id, p]),
    );
    const hoursOf = (c?: Category | null) =>
      !c ? null : (c.returnWindowHours ?? (c.returnWindowDays !== null ? c.returnWindowDays * 24 : null));
    return new Map(
      rows.map((r) => {
        const parent = r.parentId ? parents.get(r.parentId) : null;
        return [
          r.id,
          {
            hours: hoursOf(r) ?? hoursOf(parent) ?? defaultHours,
            reasons: r.returnReasons ?? parent?.returnReasons ?? null,
            allowReplacement: r.allowReplacement ?? parent?.allowReplacement ?? true,
          },
        ];
      }),
    );
  }

  async assertActive(id: string): Promise<void> {
    if (!(await this.categories.exists({ where: { id, isActive: true } }))) {
      throw new BadRequestException('Category does not exist or is inactive');
    }
  }

  private async assertExists(id: string): Promise<void> {
    if (!(await this.categories.exists({ where: { id } }))) throw new BadRequestException('Parent category not found');
  }

  private async assertNameFree(name: string, parentId: string | null, exceptId?: string): Promise<void> {
    const qb = this.categories
      .createQueryBuilder('c')
      .where('LOWER(c.name) = LOWER(:name)', { name })
      .andWhere('c.parentId IS NOT DISTINCT FROM :parentId', { parentId });
    if (exceptId) qb.andWhere('c.id <> :exceptId', { exceptId });
    if (await qb.getExists()) throw new ConflictException('A category with this name already exists here');
  }

  /** Prevents cycles when re-parenting. */
  private async assertNotDescendant(id: string, newParentId: string): Promise<void> {
    let cursor: string | null = newParentId;
    for (let depth = 0; cursor && depth < 20; depth++) {
      if (cursor === id) throw new BadRequestException('A category cannot be moved under its own sub-category');
      const parent: Category | null = await this.categories.findOne({
        where: { id: cursor },
        select: { parentId: true },
      });
      cursor = parent?.parentId ?? null;
    }
  }
}

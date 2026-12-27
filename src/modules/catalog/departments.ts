import { BadRequestException } from '@nestjs/common';
import type { SelectQueryBuilder } from 'typeorm';
import type { Product } from './entities/product.entity.js';

const goods: Record<string, string[]> = {
  vegetables: ['vegetables', 'fresh vegetables', 'vegetable'],
  fruits: ['fruit', 'fruits', 'fresh fruits'],
  furniture: ['furniture', 'home furniture'],
  steel: ['steel', 'steels', 'steel products', 'stainless steel'],
  clothing: ['clothes', 'clothing', 'apparel', 'fashion', 'garments'],
};
const services = ['electronics-repair', 'house-repair', 'gardening', 'painting', 'other-service'];
export const DEPARTMENTS = [...Object.keys(goods), ...services];
export const DEPARTMENT_FILTERS = ['all', 'products', 'services', ...DEPARTMENTS];
const field = "p.specs->>'market_department'";
export const GOODS_ONLY = `COALESCE(${field}, '') NOT IN (${services.map(key => `'${key}'`).join(', ')})`;

export function isService(specs: Record<string, string>) {
  return services.includes(specs.market_department ?? '');
}

export function checkDepartment(specs: Record<string, string>, previous?: Record<string, string>) {
  if (specs.market_department && !DEPARTMENTS.includes(specs.market_department))
    throw new BadRequestException('Unknown marketplace department');
  if (previous && isService(previous) !== isService(specs))
    throw new BadRequestException('Create a separate listing to switch between products and services');
  if (isService(specs) && !specs.service_area?.trim())
    throw new BadRequestException('Enter the area served by this provider');
}

/** Filter before counting or paginating. An explicit department wins over legacy category names. */
export function filterDepartment(qb: SelectQueryBuilder<Product>, department?: string) {
  if (!department || department === 'all') return;
  if (department === 'products') return qb.andWhere(GOODS_ONLY);
  if (department === 'services') return qb.andWhere(`NOT (${GOODS_ONLY})`);
  if (services.includes(department)) return qb.andWhere(`${field} = :department`, { department });
  if (!Object.hasOwn(goods, department)) throw new BadRequestException('Unknown marketplace department');
  return qb.andWhere(
    `(${field} = :department OR (${field} IS NULL AND p."categoryId" IN (
      WITH RECURSIVE matching AS (
        SELECT id FROM categories WHERE lower(trim(name)) IN (:...departmentNames)
        UNION SELECT c.id FROM categories c JOIN matching m ON c."parentId" = m.id
      ) SELECT id FROM matching
    )))`,
    { department, departmentNames: goods[department] },
  );
}

export function checkServiceVariants(
  specs: Record<string, string>,
  variants?: { price: number; stock: number; compareAtPrice?: number | null }[],
) {
  if (!isService(specs) || !variants) return;
  if (variants.length !== 1 || variants[0].price || variants[0].stock || variants[0].compareAtPrice)
    throw new BadRequestException('Services are by quote and cannot carry prices or stock');
}

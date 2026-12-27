import { checkServiceVariants, checkDepartment, filterDepartment, GOODS_ONLY, isService } from './departments.js';

describe('marketplace departments', () => {
  it('keeps untagged items buyable and distinguishes services', () => {
    expect(isService({})).toBe(false);
    expect(isService({ market_department: 'steel' })).toBe(false);
    expect(isService({ market_department: 'painting' })).toBe(true);
  });
  it('requires coverage and prevents changing the kind of an existing listing', () => {
    const service = { market_department: 'house-repair', service_area: 'Guntur' };
    expect(() => checkDepartment(service)).not.toThrow();
    expect(() => checkDepartment({ ...service, service_area: ' ' })).toThrow();
    expect(() => checkDepartment(service, {})).toThrow();
    expect(() => checkDepartment({}, service)).toThrow();
    expect(() => checkDepartment({ market_department: 'unknown' })).toThrow();
  });
  it('uses the same exclusions for product filtering and checkout', () => {
    const conditions: string[] = [];
    const qb = { andWhere: (sql: string) => conditions.push(sql) } as unknown as Parameters<typeof filterDepartment>[0];
    filterDepartment(qb, 'products');
    filterDepartment(qb, 'services');
    expect(conditions).toEqual([GOODS_ONLY, `NOT (${GOODS_ONLY})`]);
  });
});

it('keeps service listings quote-only', () => {
  const service = { market_department: 'gardening' };
  expect(() => checkServiceVariants(service, [{ price: 0, stock: 0 }])).not.toThrow();
  expect(() => checkServiceVariants(service, [{ price: 0, stock: 1 }])).toThrow();
  expect(() => checkServiceVariants(service, [{ price: 100, stock: 0 }])).toThrow();
  expect(() => checkServiceVariants({}, [{ price: 100, stock: 1 }])).not.toThrow();
});

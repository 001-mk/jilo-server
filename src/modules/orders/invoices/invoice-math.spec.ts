import { describe, expect, it } from 'vitest';
import {
  documentNumber,
  financialYear,
  invoiceLines,
  invoiceTotals,
  isInterState,
  partialLine,
  rupeesInWords,
} from './invoice-math.js';

const line = {
  description: 'Mango pickle 500 g',
  hsnCode: '2001',
  quantity: 2,
  unitPrice: 25_000,
  discount: 0,
  taxRate: 12,
  tax: 5_357,
  total: 50_000,
};

describe('invoice maths', () => {
  it('splits tax into CGST/SGST within a state and IGST across states', () => {
    const [intra] = invoiceLines([line], false);
    expect(intra).toMatchObject({ taxable: 44_643, cgst: 2_678, sgst: 2_679, igst: 0 });
    const [inter] = invoiceLines([line], true);
    expect(inter).toMatchObject({ taxable: 44_643, cgst: 0, sgst: 0, igst: 5_357 });
  });

  it('treats same state with different spacing/case as intra-state', () => {
    expect(isInterState('Tamil  Nadu', 'tamil nadu')).toBe(false);
    expect(isInterState('Kerala', 'Tamil Nadu')).toBe(true);
    expect(isInterState(null, 'Kerala')).toBe(true);
  });

  it('totals lines and shipping', () => {
    const totals = invoiceTotals(invoiceLines([line, line], false), 4_000);
    expect(totals).toEqual({
      taxable: 89_286,
      cgst: 5_356,
      sgst: 5_358,
      igst: 0,
      tax: 10_714,
      shipping: 4_000,
      total: 104_000,
    });
  });

  it('prorates a returned part of a line', () => {
    expect(partialLine(line, 1)).toMatchObject({ quantity: 1, tax: 2_679, total: 25_000 });
  });

  it('uses the April–March financial year in IST', () => {
    expect(financialYear(new Date('2026-11-25T10:00:00Z'))).toBe('2026-27');
    expect(financialYear(new Date('2027-03-31T18:00:00Z'))).toBe('2026-27'); // 23:30 IST, still March 31
    expect(financialYear(new Date('2027-03-31T18:31:00Z'))).toBe('2027-28'); // 00:01 IST, April 1
  });

  it('keeps document numbers within the 16-character GST limit', () => {
    expect(documentNumber('invoice', '2026-27', 123)).toBe('INV2627-000123');
    expect(documentNumber('credit_note', '2026-27', 4)).toBe('CN2627-000004');
    expect(documentNumber('invoice', '2026-27', 999_999).length).toBeLessThanOrEqual(16);
  });

  it('writes amounts in Indian words', () => {
    expect(rupeesInWords(12_345_650)).toBe(
      'Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Fifty Paise Only',
    );
    expect(rupeesInWords(100)).toBe('Rupees One Only');
    expect(rupeesInWords(2_50_00_000_00)).toBe('Rupees Two Crore Fifty Lakh Only');
  });
});

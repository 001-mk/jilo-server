/**
 * Pure GST invoice maths (integers in paise). Intra-state supply → CGST + SGST (half each);
 * inter-state → IGST. Place of supply for goods delivered to a customer = the delivery state.
 */

export interface InvoiceLineInput {
  description: string;
  hsnCode: string | null;
  quantity: number;
  unitPrice: number;
  discount: number;
  taxRate: number;
  tax: number;
  /** What the customer paid for the line (incl. GST). */
  total: number;
}

export interface InvoiceLine extends InvoiceLineInput {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
}

export interface InvoiceTotals {
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  tax: number;
  shipping: number;
  total: number;
}

const norm = (state: string | null | undefined) => (state ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Same state (ignoring case/spacing) means intra-state supply. Unknown seller state counts as inter-state. */
export const isInterState = (sellerState: string | null | undefined, buyerState: string | null | undefined) =>
  !norm(sellerState) || norm(sellerState) !== norm(buyerState);

export function invoiceLines(lines: InvoiceLineInput[], interState: boolean): InvoiceLine[] {
  return lines.map((l) => {
    const taxable = l.total - l.tax;
    const cgst = interState ? 0 : Math.floor(l.tax / 2);
    return { ...l, taxable, cgst, sgst: interState ? 0 : l.tax - cgst, igst: interState ? l.tax : 0 };
  });
}

export function invoiceTotals(lines: InvoiceLine[], shipping: number): InvoiceTotals {
  const sum = (pick: (l: InvoiceLine) => number) => lines.reduce((s, l) => s + pick(l), 0);
  const tax = sum((l) => l.tax);
  return {
    taxable: sum((l) => l.taxable),
    cgst: sum((l) => l.cgst),
    sgst: sum((l) => l.sgst),
    igst: sum((l) => l.igst),
    tax,
    shipping,
    total: sum((l) => l.total) + shipping,
  };
}

/** Part of a line for a credit note (some units returned). */
export function partialLine(line: InvoiceLineInput, quantity: number): InvoiceLineInput {
  const ratio = quantity / line.quantity;
  return {
    ...line,
    quantity,
    discount: Math.round(line.discount * ratio),
    tax: Math.round(line.tax * ratio),
    total: Math.round(line.total * ratio),
  };
}

/** Indian financial year (April–March) in IST, e.g. 2026-11-25 → "2026-27". */
export function financialYear(date: Date): string {
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  const year = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${year}-${String((year + 1) % 100).padStart(2, '0')}`;
}

/** GST allows at most 16 characters: "INV2627-000123" / "CN2627-000004". */
export function documentNumber(kind: 'invoice' | 'credit_note', fy: string, sequence: number): string {
  const prefix = kind === 'invoice' ? 'INV' : 'CN';
  return `${prefix}${fy.slice(2, 4)}${fy.slice(5, 7)}-${String(sequence).padStart(6, '0')}`;
}

const ONES = [
  '',
  'One',
  'Two',
  'Three',
  'Four',
  'Five',
  'Six',
  'Seven',
  'Eight',
  'Nine',
  'Ten',
  'Eleven',
  'Twelve',
  'Thirteen',
  'Fourteen',
  'Fifteen',
  'Sixteen',
  'Seventeen',
  'Eighteen',
  'Nineteen',
];
const TENS = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
const below100 = (n: number) => (n < 20 ? ONES[n]! : `${TENS[Math.floor(n / 10)]}${n % 10 ? ` ${ONES[n % 10]}` : ''}`);
const below1000 = (n: number) =>
  n >= 100 ? `${ONES[Math.floor(n / 100)]} Hundred${n % 100 ? ` ${below100(n % 100)}` : ''}` : below100(n);

/** Indian numbering in words, e.g. 123456.5 → "Rupees One Lakh Twenty Three Thousand Four Hundred Fifty Six and Fifty Paise Only". */
export function rupeesInWords(paise: number): string {
  const rupees = Math.floor(Math.abs(paise) / 100);
  const p = Math.abs(paise) % 100;
  const parts: string[] = [];
  let n = rupees;
  for (const [size, name] of [
    [10_000_000, 'Crore'],
    [100_000, 'Lakh'],
    [1000, 'Thousand'],
  ] as const) {
    if (n >= size) {
      parts.push(
        `${rupees >= 1_000_000_000 && name === 'Crore' ? rupeesInWords(Math.floor(n / size) * 100).replace(/^Rupees | Only$/g, '') : below1000(Math.floor(n / size))} ${name}`,
      );
      n %= size;
    }
  }
  if (n) parts.push(below1000(n));
  const words = parts.join(' ') || 'Zero';
  return `Rupees ${words}${p ? ` and ${below100(p)} Paise` : ''} Only`;
}

import type { TaxDocument } from './tax-document.entity.js';

const esc = (v: string | number | boolean | null | undefined) =>
  String(v ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!,
  );
const inr = (paise: number) =>
  `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const day = (iso: string | Date) =>
  new Date(iso).toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: 'Asia/Kolkata',
  });

/** Self-contained printable page (inline CSS only: the route's CSP allows nothing else). */
export function renderTaxDocument(doc: TaxDocument): string {
  const d = doc.data;
  const credit = doc.kind === 'credit_note';
  const title = credit ? 'Credit Note' : d.seller.gstin ? 'Tax Invoice' : 'Invoice';
  const taxHead = d.interState ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>';
  const rows = d.lines
    .map(
      (
        l,
        i,
      ) => `<tr><td>${i + 1}</td><td>${esc(l.description)}</td><td>${esc(l.hsnCode ?? '—')}</td><td class="n">${l.quantity}</td>
<td class="n">${inr(l.unitPrice)}</td><td class="n">${l.discount ? inr(l.discount) : '—'}</td><td class="n">${inr(l.taxable)}</td><td class="n">${l.taxRate}%</td>
${d.interState ? `<td class="n">${inr(l.igst)}</td>` : `<td class="n">${inr(l.cgst)}</td><td class="n">${inr(l.sgst)}</td>`}<td class="n">${inr(l.total)}</td></tr>`,
    )
    .join('');
  const t = d.totals;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${esc(title)} ${esc(doc.number)}</title><style>
*{box-sizing:border-box}body{font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1f2933;margin:0;background:#f4f5f7}
.page{max-width:900px;margin:24px auto;background:#fff;padding:32px;border-radius:12px;box-shadow:0 1px 3px rgba(0,0,0,.08)}
h1{font-size:22px;margin:0}.muted{color:#6b7280}.top{display:flex;justify-content:space-between;gap:24px;border-bottom:2px solid #111;padding-bottom:14px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin:18px 0}.box h3{font-size:11px;letter-spacing:.08em;text-transform:uppercase;color:#6b7280;margin:0 0 4px}
table{width:100%;border-collapse:collapse;margin-top:8px}th,td{border:1px solid #e5e7eb;padding:6px 8px;text-align:left;vertical-align:top}th{background:#f9fafb;font-size:11px}
.n{text-align:right;white-space:nowrap}.totals{margin-left:auto;width:320px;margin-top:12px}.totals td{border:none;padding:3px 0}.grand td{border-top:2px solid #111;font-weight:700;font-size:15px;padding-top:6px}
.foot{margin-top:28px;display:flex;justify-content:space-between;gap:24px;font-size:12px}.sign{text-align:right}.bar{max-width:900px;margin:16px auto 0;text-align:right}
button{font:inherit;padding:8px 16px;border-radius:8px;border:0;background:#111;color:#fff;cursor:pointer}
@media print{body{background:#fff}.page{box-shadow:none;margin:0;max-width:none;border-radius:0;padding:0}.bar{display:none}}
@media (max-width:640px){.page{padding:16px;margin:0;border-radius:0}.grid{grid-template-columns:1fr}.top{flex-direction:column}table{font-size:11px}.totals{width:100%}}
</style></head><body>
<div class="bar"><button onclick="window.print()">Print / Save as PDF</button></div>
<main class="page">
<div class="top"><div><h1>${esc(title)}</h1><div class="muted">${credit ? 'Issued for goods returned' : 'Original for recipient'}</div></div>
<div><div><strong>${credit ? 'Credit note' : 'Invoice'} no:</strong> ${esc(doc.number)}</div><div><strong>Date:</strong> ${day(doc.issuedAt)}</div>
${credit ? `<div><strong>Against invoice:</strong> ${esc(d.originalInvoiceNumber)} (${day(d.originalInvoiceDate!)})</div><div><strong>Return:</strong> ${esc(d.returnNumber)}</div>` : ''}
<div><strong>Order:</strong> ${esc(d.vendorOrderNumber)} · ${day(d.orderDate)}</div></div></div>
<div class="grid"><div class="box"><h3>Sold by</h3><strong>${esc(d.seller.name)}</strong><div>${esc(d.seller.address)}</div>
${d.seller.gstin ? `<div><strong>GSTIN:</strong> ${esc(d.seller.gstin)}</div>` : '<div class="muted">Seller not registered under GST</div>'}</div>
<div class="box"><h3>Bill to / Ship to</h3><strong>${esc(d.buyer.name)}</strong><div>${esc(d.shipTo)}</div>
<div><strong>Place of supply:</strong> ${esc(d.placeOfSupply)}</div></div></div>
<table><thead><tr><th>#</th><th>Item</th><th>HSN</th><th class="n">Qty</th><th class="n">Rate</th><th class="n">Discount</th><th class="n">Taxable</th><th class="n">GST</th>${taxHead}<th class="n">Total</th></tr></thead><tbody>${rows}</tbody></table>
<table class="totals"><tbody><tr><td>Taxable value</td><td class="n">${inr(t.taxable)}</td></tr>
${d.interState ? `<tr><td>IGST</td><td class="n">${inr(t.igst)}</td></tr>` : `<tr><td>CGST</td><td class="n">${inr(t.cgst)}</td></tr><tr><td>SGST</td><td class="n">${inr(t.sgst)}</td></tr>`}
${t.shipping ? `<tr><td>Shipping</td><td class="n">${inr(t.shipping)}</td></tr>` : ''}
<tr class="grand"><td>${credit ? 'Credit amount' : 'Total'}</td><td class="n">${inr(t.total)}</td></tr></tbody></table>
<p><strong>Amount in words:</strong> ${esc(d.amountInWords)}</p>
<div class="foot"><div class="muted">Payment: ${esc(d.paymentMethod === 'cod' ? 'Cash on delivery' : 'Paid online')}. Prices include GST where shown. Tax is not payable on reverse charge.<br>
Sold through ${esc(d.marketplace.name)}${d.marketplace.gstin ? ` (e-commerce operator GSTIN ${esc(d.marketplace.gstin)})` : ''}. This is a computer-generated document and needs no signature.</div>
<div class="sign">For ${esc(d.seller.name)}<br><br><span class="muted">Authorised signatory</span></div></div>
</main></body></html>`;
}

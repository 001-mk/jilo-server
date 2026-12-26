import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, type EntityManager } from 'typeorm';
import type { AppConfig } from '../../../config/configuration.js';
import { VendorOrderStatus } from '../../../common/enums.js';
import { Vendor, type VendorAddress } from '../../vendors/vendor.entity.js';
import { OrderItem } from '../entities/order-item.entity.js';
import { VendorOrder } from '../entities/vendor-order.entity.js';
import { SHIPPED_STATES } from '../order-status.js';
import { ReturnRequest, ReturnStatus } from '../returns/return-request.entity.js';
import {
  documentNumber,
  financialYear,
  invoiceLines,
  invoiceTotals,
  isInterState,
  partialLine,
  rupeesInWords,
  type InvoiceLineInput,
} from './invoice-math.js';
import { renderTaxDocument } from './invoice-html.js';
import {
  TaxDocument,
  type TaxDocumentData,
  type TaxDocumentKind,
  type TaxDocumentParty,
} from './tax-document.entity.js';

type Viewer = { as: 'customer'; userId: string } | { as: 'vendor'; vendorId: string } | { as: 'admin' };

/**
 * GST tax invoices (issued when a package ships) and credit notes (issued when a return is
 * received). Numbers run per seller per financial year without gaps, as GST requires.
 */
@Injectable()
export class InvoicesService {
  private readonly logger = new Logger(InvoicesService.name);
  private readonly marketplace: { name: string; gstin: string | null };

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    config: ConfigService<AppConfig, true>,
  ) {
    this.marketplace = {
      name: config.get('legalName', { infer: true }) || config.get('appName', { infer: true }),
      gstin: config.get('platformGstin', { infer: true }) || null,
    };
  }

  private get docs() {
    return this.dataSource.getRepository(TaxDocument);
  }

  /** Idempotent: returns the existing invoice if there is one. Only once the goods have shipped. */
  async issueInvoice(vendorOrderId: string): Promise<TaxDocument> {
    const existing = await this.docs.findOneBy({ vendorOrderId, kind: 'invoice' });
    if (existing) return existing;
    return this.dataSource.transaction(async (manager) => {
      const vo = await manager.findOne(VendorOrder, {
        where: { id: vendorOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!vo) throw new NotFoundException('Order not found');
      const again = await manager.findOneBy(TaxDocument, { vendorOrderId, kind: 'invoice' });
      if (again) return again;
      if (!SHIPPED_STATES.has(vo.status)) throw new BadRequestException('The invoice is issued once the package ships');
      const items = await manager.findBy(OrderItem, { vendorOrderId });
      const data = await this.buildData(manager, vo, items.map(toLineInput), vo.shippingTotal);
      return this.insert(manager, 'invoice', vo, data, null);
    });
  }

  /** Credit note for a received return, adjusting the package's invoice. Idempotent. */
  async issueCreditNote(returnRequestId: string): Promise<TaxDocument> {
    const existing = await this.docs.findOneBy({ returnRequestId });
    if (existing) return existing;
    const rr = await this.dataSource.getRepository(ReturnRequest).findOneBy({ id: returnRequestId });
    if (!rr) throw new NotFoundException('Return not found');
    if (rr.status !== ReturnStatus.RECEIVED)
      throw new BadRequestException('A credit note is issued once the return is received');
    const invoice = await this.issueInvoice(rr.vendorOrderId);
    return this.dataSource.transaction(async (manager) => {
      const vo = await manager.findOneOrFail(VendorOrder, {
        where: { id: rr.vendorOrderId },
        lock: { mode: 'pessimistic_write' },
      });
      const again = await manager.findOneBy(TaxDocument, { returnRequestId });
      if (again) return again;
      const items = new Map((await manager.findBy(OrderItem, { vendorOrderId: vo.id })).map((i) => [i.id, i]));
      const lines = rr.items
        .map((l) => ({ item: items.get(l.orderItemId), quantity: l.quantity }))
        .filter((x): x is { item: OrderItem; quantity: number } => Boolean(x.item))
        .map(({ item, quantity }) => partialLine(toLineInput(item), quantity));
      const data = await this.buildData(manager, vo, lines, 0);
      data.originalInvoiceNumber = invoice.number;
      data.originalInvoiceDate = invoice.issuedAt.toISOString();
      data.reason = 'Goods returned';
      data.returnNumber = rr.returnNumber;
      return this.insert(manager, 'credit_note', vo, data, rr.id);
    });
  }

  /** Printable HTML (the browser's "Save as PDF" makes the PDF). Checks the viewer may see it. */
  async invoiceHtml(vendorOrderId: string, viewer: Viewer): Promise<string> {
    await this.assertCanView(vendorOrderId, viewer);
    return renderTaxDocument(await this.issueInvoice(vendorOrderId));
  }

  async creditNoteHtml(returnRequestId: string, viewer: Viewer): Promise<string> {
    const rr = await this.dataSource.getRepository(ReturnRequest).findOneBy({ id: returnRequestId });
    if (!rr) throw new NotFoundException('Return not found');
    await this.assertCanView(rr.vendorOrderId, viewer);
    return renderTaxDocument(await this.issueCreditNote(returnRequestId));
  }

  /** Documents of a period for GST filing (GSTR-1) exports. */
  async register(params: { from: Date; to: Date; vendorId?: string }) {
    const qb = this.docs
      .createQueryBuilder('d')
      .where('d.issuedAt >= :from AND d.issuedAt < :to', params)
      .orderBy('d.issuedAt', 'ASC')
      .limit(5000);
    if (params.vendorId) qb.andWhere('d.vendorId = :vendorId', { vendorId: params.vendorId });
    const rows = await qb.getMany();
    return rows.map((d) => ({
      kind: d.kind,
      number: d.number,
      issuedAt: d.issuedAt,
      seller: d.data.seller.name,
      sellerGstin: d.data.seller.gstin,
      buyerState: d.data.placeOfSupply,
      interState: d.data.interState,
      orderNumber: d.data.vendorOrderNumber,
      originalInvoiceNumber: d.data.originalInvoiceNumber ?? null,
      ...d.data.totals,
    }));
  }

  /** Issue invoices for packages that shipped without one (e.g. before this feature). Safe to repeat. */
  async issueMissing(limit = 200): Promise<number> {
    const rows = (await this.dataSource.query(
      `SELECT vo.id FROM vendor_orders vo
        WHERE vo.status IN ('shipped', 'out_for_delivery', 'delivered', 'returned')
          AND NOT EXISTS (SELECT 1 FROM tax_documents d WHERE d."vendorOrderId" = vo.id AND d.kind = 'invoice')
        ORDER BY vo."updatedAt" ASC LIMIT $1`,
      [limit],
    )) as { id: string }[];
    let issued = 0;
    for (const { id } of rows) {
      await this.issueInvoice(id).then(
        () => issued++,
        (err: Error) => this.logger.warn(`Invoice for ${id} not issued: ${err.message}`),
      );
    }
    return issued;
  }

  // ---------------- internals ----------------

  private async assertCanView(vendorOrderId: string, viewer: Viewer) {
    if (viewer.as === 'admin') return;
    const rows = (await this.dataSource.query(
      `SELECT vo."vendorId", o."userId", vo.status FROM vendor_orders vo JOIN orders o ON o.id = vo."orderId" WHERE vo.id = $1`,
      [vendorOrderId],
    )) as { vendorId: string; userId: string; status: VendorOrderStatus }[];
    const row = rows[0];
    const allowed = row && (viewer.as === 'vendor' ? row.vendorId === viewer.vendorId : row.userId === viewer.userId);
    if (!allowed) throw new NotFoundException('Invoice not found');
  }

  private async buildData(
    manager: EntityManager,
    vo: VendorOrder,
    inputs: InvoiceLineInput[],
    shipping: number,
  ): Promise<TaxDocumentData> {
    const vendor = await manager.findOneOrFail(Vendor, { where: { id: vo.vendorId } });
    const [order] = (await manager.query(
      `SELECT "orderNumber", "placedAt", "createdAt", "paymentMethod", "shippingAddress", "contactEmail" FROM orders WHERE id = $1`,
      [vo.orderId],
    )) as {
      orderNumber: string;
      placedAt: Date | null;
      createdAt: Date;
      paymentMethod: string;
      shippingAddress: Record<string, string | null>;
      contactEmail: string;
    }[];
    const ship = order!.shippingAddress;
    const shipTo = [
      ship.fullName,
      ship.line1,
      ship.line2,
      ship.landmark,
      `${ship.city}, ${ship.state} ${ship.postalCode}`,
      ship.country,
    ]
      .filter(Boolean)
      .join(', ');
    const seller: TaxDocumentParty = {
      name: vendor.storeName,
      gstin: vendor.gstin,
      address: formatAddress(vendor.address),
      state: vendor.address?.state ?? '',
      email: vendor.contactEmail,
      phone: vendor.contactPhone,
    };
    const buyer: TaxDocumentParty = {
      name: ship.fullName ?? '',
      gstin: null,
      address: shipTo,
      state: ship.state ?? '',
      email: order!.contactEmail,
      phone: ship.phone,
    };
    const interState = isInterState(seller.state, buyer.state);
    const lines = invoiceLines(inputs, interState);
    const totals = invoiceTotals(lines, shipping);
    return {
      seller,
      buyer,
      shipTo,
      placeOfSupply: buyer.state,
      interState,
      orderNumber: order!.orderNumber,
      vendorOrderNumber: vo.vendorOrderNumber,
      orderDate: (order!.placedAt ?? order!.createdAt).toISOString(),
      paymentMethod: order!.paymentMethod,
      lines,
      totals,
      amountInWords: rupeesInWords(totals.total),
      marketplace: this.marketplace,
    };
  }

  private async insert(
    manager: EntityManager,
    kind: TaxDocumentKind,
    vo: VendorOrder,
    data: TaxDocumentData,
    returnRequestId: string | null,
  ) {
    const fy = financialYear(new Date());
    // Atomic per seller + year + kind: concurrent issues get consecutive numbers, never the same one.
    const [row] = (await manager.query(
      `INSERT INTO invoice_sequences ("vendorId", "financialYear", kind, last) VALUES ($1, $2, $3, 1)
       ON CONFLICT ("vendorId", "financialYear", kind) DO UPDATE SET last = invoice_sequences.last + 1
       RETURNING last`,
      [vo.vendorId, fy, kind],
    )) as { last: number }[];
    const number = documentNumber(kind, fy, Number(row!.last));
    return manager.save(
      manager.create(TaxDocument, {
        kind,
        number,
        financialYear: fy,
        vendorId: vo.vendorId,
        vendorOrderId: vo.id,
        returnRequestId,
        data,
      }),
    );
  }
}

const toLineInput = (i: OrderItem): InvoiceLineInput => ({
  description: i.variantTitle && i.variantTitle !== 'Default' ? `${i.productName} (${i.variantTitle})` : i.productName,
  hsnCode: i.hsnCode,
  quantity: i.quantity,
  unitPrice: i.unitPrice,
  discount: i.discountAmount,
  taxRate: Number(i.taxRate),
  tax: i.taxAmount,
  total: i.lineTotal,
});

const formatAddress = (a: VendorAddress | null) =>
  a ? [a.line1, a.line2, [a.city, a.state, a.postalCode].filter(Boolean).join(', ')].filter(Boolean).join(', ') : '';

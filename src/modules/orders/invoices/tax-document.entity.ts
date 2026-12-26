import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn, Unique } from 'typeorm';
import type { InvoiceLine, InvoiceTotals } from './invoice-math.js';

export interface TaxDocumentParty {
  name: string;
  gstin: string | null;
  address: string;
  state: string;
  email?: string | null;
  phone?: string | null;
}

/** Everything printed on the document, frozen when it is issued. */
export interface TaxDocumentData {
  seller: TaxDocumentParty;
  buyer: TaxDocumentParty;
  shipTo: string;
  placeOfSupply: string;
  interState: boolean;
  orderNumber: string;
  vendorOrderNumber: string;
  orderDate: string;
  paymentMethod: string;
  lines: InvoiceLine[];
  totals: InvoiceTotals;
  amountInWords: string;
  marketplace: { name: string; gstin: string | null };
  /** Credit notes: the invoice they adjust and why. */
  originalInvoiceNumber?: string;
  originalInvoiceDate?: string;
  reason?: string;
  returnNumber?: string;
}

export type TaxDocumentKind = 'invoice' | 'credit_note';

/** A seller's GST tax invoice (one per package) or credit note (one per received return). Never edited. */
@Entity('tax_documents')
@Unique(['vendorId', 'number'])
@Index(['vendorId', 'issuedAt'])
// One invoice per package (partial unique index, created in the ReturnsAndTaxes migration).
@Index('UQ_tax_documents_invoice_per_package', { synchronize: false })
export class TaxDocument {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 12 })
  kind: TaxDocumentKind;

  @Column({ type: 'varchar', length: 16 })
  number: string;

  @Column({ type: 'varchar', length: 7 })
  financialYear: string;

  @Column({ type: 'uuid' })
  vendorId: string;

  @Index()
  @Column({ type: 'uuid' })
  vendorOrderId: string;

  @Index({ unique: true })
  @Column({ type: 'uuid', nullable: true })
  returnRequestId: string | null;

  @Column({ type: 'jsonb' })
  data: TaxDocumentData;

  @CreateDateColumn({ type: 'timestamptz' })
  issuedAt: Date;
}

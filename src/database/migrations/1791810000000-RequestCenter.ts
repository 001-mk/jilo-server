import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYSTEM_ROLES } from '../../common/permissions.js';

const GRANTS: [string, string[]][] = [
  [SYSTEM_ROLES.superAdmin.id, ['requests.manage', 'support.manage']],
  [SYSTEM_ROLES.admin.id, ['requests.manage', 'support.manage']],
  [SYSTEM_ROLES.support.id, ['support.manage']],
  [SYSTEM_ROLES.orderManager.id, ['support.manage']],
  [SYSTEM_ROLES.vendorManager.id, ['requests.manage', 'support.manage']],
  [SYSTEM_ROLES.finance.id, ['requests.manage']],
];

/**
 * Exception handling: central vendor requests (commission, tax rate, attribute values, category
 * correction, profile changes, early payout, settlement disputes, appeals, closure) with history and
 * documents; support tickets with messages; duplicate-payment refunds; checkout idempotency keys;
 * order acceptance escalation; variant barcodes.
 */
export class RequestCenter1791810000000 implements MigrationInterface {
  name = 'RequestCenter1791810000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "duplicate_payments" (
      "providerPaymentId" character varying(64) NOT NULL,
      "orderId" uuid NOT NULL,
      "amount" bigint NOT NULL,
      "refundId" character varying(64),
      "refundedAt" TIMESTAMP WITH TIME ZONE,
      "error" character varying(300),
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_duplicate_payments" PRIMARY KEY ("providerPaymentId")
    )`);

    await q.query(`CREATE TABLE "checkout_keys" (
      "userId" uuid NOT NULL,
      "key" character varying(64) NOT NULL,
      "orderId" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_checkout_keys" PRIMARY KEY ("userId", "key")
    )`);
    await q.query(`CREATE INDEX "IDX_checkout_keys_created" ON "checkout_keys" ("createdAt")`);

    await q.query(`ALTER TABLE "vendor_orders" ADD COLUMN "acceptanceEscalatedAt" TIMESTAMP WITH TIME ZONE`);
    await q.query(`ALTER TABLE "product_variants" ADD COLUMN "barcode" character varying(14)`);
    await q.query(
      `CREATE INDEX "IDX_product_variants_barcode" ON "product_variants" ("barcode") WHERE "barcode" IS NOT NULL`,
    );

    await q.query(`CREATE TABLE "vendor_requests" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "number" character varying(20) NOT NULL,
      "vendorId" uuid NOT NULL,
      "type" character varying(30) NOT NULL,
      "status" character varying(20) NOT NULL DEFAULT 'pending',
      "subject" character varying(160) NOT NULL,
      "details" character varying(4000) NOT NULL DEFAULT '',
      "payload" jsonb NOT NULL DEFAULT '{}',
      "resolution" jsonb,
      "adminNote" character varying(1000),
      "productId" uuid,
      "createdById" uuid NOT NULL,
      "reviewedById" uuid,
      "reviewedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_requests" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_vendor_requests_number" UNIQUE ("number"),
      CONSTRAINT "FK_vendor_requests_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_vendor_requests_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE SET NULL
    )`);
    await q.query(`CREATE INDEX "IDX_vendor_requests_status" ON "vendor_requests" ("status", "type", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_vendor_requests_vendor" ON "vendor_requests" ("vendorId", "createdAt")`);
    await q.query(`CREATE TABLE "vendor_request_history" (
      "id" bigserial NOT NULL,
      "requestId" uuid NOT NULL,
      "action" character varying(30) NOT NULL,
      "note" character varying(1000),
      "actorId" uuid,
      "actorRole" character varying(10) NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_request_history" PRIMARY KEY ("id"),
      CONSTRAINT "FK_vrh_request" FOREIGN KEY ("requestId") REFERENCES "vendor_requests"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE TABLE "vendor_request_documents" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "requestId" uuid NOT NULL,
      "fileKey" character varying(300) NOT NULL,
      "fileName" character varying(200) NOT NULL,
      "contentType" character varying(60) NOT NULL,
      "size" integer NOT NULL,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_request_documents" PRIMARY KEY ("id"),
      CONSTRAINT "FK_vrd_request" FOREIGN KEY ("requestId") REFERENCES "vendor_requests"("id") ON DELETE CASCADE
    )`);

    await q.query(`CREATE TABLE "support_tickets" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "number" character varying(20) NOT NULL,
      "createdById" uuid NOT NULL,
      "requesterRole" character varying(10) NOT NULL,
      "customerId" uuid,
      "vendorId" uuid,
      "orderId" uuid,
      "vendorOrderId" uuid,
      "category" character varying(20) NOT NULL,
      "subject" character varying(160) NOT NULL,
      "status" character varying(20) NOT NULL DEFAULT 'open',
      "priority" character varying(10) NOT NULL DEFAULT 'normal',
      "assignedToId" uuid,
      "sellerCanReply" boolean NOT NULL DEFAULT false,
      "locked" boolean NOT NULL DEFAULT false,
      "lastMessageAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "firstResponseAt" TIMESTAMP WITH TIME ZONE,
      "resolvedAt" TIMESTAMP WITH TIME ZONE,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_support_tickets" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_support_tickets_number" UNIQUE ("number"),
      CONSTRAINT "FK_support_tickets_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE SET NULL,
      CONSTRAINT "FK_support_tickets_order" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE SET NULL
    )`);
    await q.query(
      `CREATE INDEX "IDX_support_tickets_status" ON "support_tickets" ("status", "priority", "lastMessageAt")`,
    );
    await q.query(`CREATE INDEX "IDX_support_tickets_customer" ON "support_tickets" ("customerId", "createdAt")`);
    await q.query(`CREATE INDEX "IDX_support_tickets_vendor" ON "support_tickets" ("vendorId", "createdAt")`);
    await q.query(`CREATE TABLE "ticket_messages" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "ticketId" uuid NOT NULL,
      "authorId" uuid NOT NULL,
      "authorRole" character varying(10) NOT NULL,
      "body" character varying(4000) NOT NULL,
      "internal" boolean NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_ticket_messages" PRIMARY KEY ("id"),
      CONSTRAINT "FK_ticket_messages_ticket" FOREIGN KEY ("ticketId") REFERENCES "support_tickets"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_ticket_messages_ticket" ON "ticket_messages" ("ticketId", "createdAt")`);

    for (const [id, perms] of GRANTS) {
      await q.query(
        `UPDATE staff_roles SET permissions = ARRAY(SELECT DISTINCT unnest(permissions || $2::text[])) WHERE id = $1`,
        [id, perms],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(
      `UPDATE staff_roles SET permissions = array_remove(array_remove(permissions, 'requests.manage'), 'support.manage')`,
    );
    await q.query(`DROP TABLE IF EXISTS "ticket_messages"`);
    await q.query(`DROP TABLE IF EXISTS "support_tickets"`);
    await q.query(`DROP TABLE IF EXISTS "vendor_request_documents"`);
    await q.query(`DROP TABLE IF EXISTS "vendor_request_history"`);
    await q.query(`DROP TABLE IF EXISTS "vendor_requests"`);
    await q.query(`DROP INDEX IF EXISTS "public"."IDX_product_variants_barcode"`);
    await q.query(`ALTER TABLE "product_variants" DROP COLUMN IF EXISTS "barcode"`);
    await q.query(`ALTER TABLE "vendor_orders" DROP COLUMN IF EXISTS "acceptanceEscalatedAt"`);
    await q.query(`DROP TABLE IF EXISTS "checkout_keys"`);
    await q.query(`DROP TABLE IF EXISTS "duplicate_payments"`);
  }
}

import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Made-to-order products (buyer details + reference files on the cart line and order item)
 * and buyer–seller chat (one conversation per customer and store).
 */
export class CustomizationAndChat1791930000000 implements MigrationInterface {
  name = 'CustomizationAndChat1791930000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "isCustomizable" boolean NOT NULL DEFAULT false`);
    await q.query(
      `ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "customizationRequired" boolean NOT NULL DEFAULT false`,
    );
    await q.query(`ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "customizationHint" character varying(500)`);
    await q.query(`ALTER TABLE "cart_items" ADD COLUMN IF NOT EXISTS "customization" jsonb`);
    await q.query(`ALTER TABLE "order_items" ADD COLUMN IF NOT EXISTS "customization" jsonb`);

    await q.query(`CREATE TABLE IF NOT EXISTS "chat_conversations" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "customerId" uuid NOT NULL,
      "productId" uuid,
      "lastMessage" character varying(200) NOT NULL DEFAULT '',
      "lastSender" character varying(10),
      "lastMessageAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      "customerUnread" integer NOT NULL DEFAULT 0,
      "vendorUnread" integer NOT NULL DEFAULT 0,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_chat_conversations" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_chat_conversations_pair" UNIQUE ("vendorId", "customerId"),
      CONSTRAINT "FK_chat_conversations_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_chat_conversations_customer" FOREIGN KEY ("customerId") REFERENCES "users"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_chat_conversations_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE SET NULL
    )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_chat_conversations_vendor" ON "chat_conversations" ("vendorId", "lastMessageAt" DESC)`,
    );
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_chat_conversations_customer" ON "chat_conversations" ("customerId", "lastMessageAt" DESC)`,
    );

    await q.query(`CREATE TABLE IF NOT EXISTS "chat_messages" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "conversationId" uuid NOT NULL,
      "senderRole" character varying(10) NOT NULL,
      "senderId" uuid,
      "body" text NOT NULL DEFAULT '',
      "attachments" jsonb NOT NULL DEFAULT '[]',
      "productId" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_chat_messages" PRIMARY KEY ("id"),
      CONSTRAINT "CHK_chat_messages_sender" CHECK ("senderRole" IN ('customer', 'vendor')),
      CONSTRAINT "FK_chat_messages_conversation" FOREIGN KEY ("conversationId") REFERENCES "chat_conversations"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_chat_messages_sender" FOREIGN KEY ("senderId") REFERENCES "users"("id") ON DELETE SET NULL,
      CONSTRAINT "FK_chat_messages_product" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE SET NULL
    )`);
    await q.query(
      `CREATE INDEX IF NOT EXISTS "IDX_chat_messages_conversation" ON "chat_messages" ("conversationId", "createdAt" DESC)`,
    );
  }

  public async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE IF EXISTS "chat_messages"`);
    await q.query(`DROP TABLE IF EXISTS "chat_conversations"`);
    await q.query(`ALTER TABLE "order_items" DROP COLUMN IF EXISTS "customization"`);
    await q.query(`ALTER TABLE "cart_items" DROP COLUMN IF EXISTS "customization"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "customizationHint"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "customizationRequired"`);
    await q.query(`ALTER TABLE "products" DROP COLUMN IF EXISTS "isCustomizable"`);
  }
}

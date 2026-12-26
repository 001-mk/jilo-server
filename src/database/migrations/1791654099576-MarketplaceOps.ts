import { MigrationInterface, QueryRunner } from 'typeorm';

export class MarketplaceOps1791654099576 implements MigrationInterface {
  name = 'MarketplaceOps1791654099576';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_9f4776292b591183012124dfae"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_2c7a8f7dc54ed45db900cc2875"`);
    await queryRunner.query(
      `CREATE TYPE "public"."vendor_ledger_entries_type_enum" AS ENUM('sale', 'return', 'payout', 'payout_reversal', 'adjustment')`,
    );
    await queryRunner.query(
      `CREATE TABLE "vendor_ledger_entries" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" uuid NOT NULL, "type" "public"."vendor_ledger_entries_type_enum" NOT NULL, "amount" bigint NOT NULL, "currency" character(3) NOT NULL, "availableAt" TIMESTAMP WITH TIME ZONE NOT NULL, "vendorOrderId" uuid, "payoutId" uuid, "note" character varying(300), "createdById" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_ee595a7f325874d0ba590c69314" UNIQUE ("type", "payoutId"), CONSTRAINT "UQ_9c896a81dabc4b27dbfa03fa866" UNIQUE ("type", "vendorOrderId"), CONSTRAINT "PK_6271ff464fcaee2e455b6433a09" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_43a2f4759be546b0876c52e075" ON "vendor_ledger_entries"  ("vendorId", "availableAt") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_477b586000c4dd57c125855866" ON "vendor_ledger_entries"  ("vendorId", "createdAt") `,
    );
    await queryRunner.query(
      `CREATE TABLE "webhook_events" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "provider" character varying(20) NOT NULL, "eventId" character varying(120) NOT NULL, "eventType" character varying(60) NOT NULL, "receivedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_98f2cff1929323fc1166e80938a" UNIQUE ("provider", "eventId"), CONSTRAINT "PK_4cba37e6a0acb5e1fc49c34ebfd" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."shipments_status_enum" AS ENUM('created', 'awb_assigned', 'pickup_scheduled', 'in_transit', 'out_for_delivery', 'delivered', 'undelivered', 'rto_initiated', 'rto_delivered', 'cancelled', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "shipments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorOrderId" uuid NOT NULL, "provider" character varying(20) NOT NULL, "providerOrderId" character varying(40), "providerShipmentId" character varying(40), "awb" character varying(40), "courierName" character varying(80), "status" "public"."shipments_status_enum" NOT NULL DEFAULT 'created', "rawStatus" character varying(80), "labelUrl" character varying(512), "trackingUrl" character varying(512), "weightGrams" integer NOT NULL, "lengthCm" smallint NOT NULL, "breadthCm" smallint NOT NULL, "heightCm" smallint NOT NULL, "pickupScheduledAt" TIMESTAMP WITH TIME ZONE, "expectedDeliveryAt" TIMESTAMP WITH TIME ZONE, "lastEventAt" TIMESTAMP WITH TIME ZONE, "error" character varying(300), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "REL_69bcd1f07ad755749a6f71abbc" UNIQUE ("vendorOrderId"), CONSTRAINT "PK_6deda4532ac542a93eab214b564" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_69bcd1f07ad755749a6f71abbc" ON "shipments"  ("vendorOrderId") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_6921250a00007acbba70022822" ON "shipments"  ("awb") `);
    await queryRunner.query(
      `CREATE TABLE "shipment_events" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "shipmentId" uuid NOT NULL, "rawStatus" character varying(80) NOT NULL, "description" character varying(300), "location" character varying(120), "occurredAt" TIMESTAMP WITH TIME ZONE NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_7b0a3472d831235c62d41c68d68" UNIQUE ("shipmentId", "rawStatus", "occurredAt"), CONSTRAINT "PK_80a42a8d00d59cbfab38e1d0872" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_3b41e0a18a677b5cd0e303a8a6" ON "shipment_events"  ("shipmentId", "occurredAt") `,
    );
    await queryRunner.query(`CREATE TYPE "public"."uploads_status_enum" AS ENUM('pending', 'ready', 'rejected')`);
    await queryRunner.query(
      `CREATE TABLE "uploads" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ownerId" uuid NOT NULL, "folder" character varying(20) NOT NULL, "tmpKey" character varying(255) NOT NULL, "key" character varying(255) NOT NULL, "contentType" character varying(40) NOT NULL, "size" integer NOT NULL, "status" "public"."uploads_status_enum" NOT NULL DEFAULT 'pending', "url" character varying(512), "rejectReason" character varying(200), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "confirmedAt" TIMESTAMP WITH TIME ZONE, CONSTRAINT "PK_d1781d1eedd7459314f60f39bd3" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_0dcc068a4dbdf0951c7f4dd7a6" ON "uploads"  ("ownerId") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_34365d7c50a3c5442d5d0b3a48" ON "uploads"  ("key") `);
    await queryRunner.query(`CREATE INDEX "IDX_3fc8b3eeab38f30d6f49102f87" ON "uploads"  ("status", "createdAt") `);
    await queryRunner.query(`ALTER TABLE "vendor_orders" DROP COLUMN "payoutId"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP COLUMN "createdById"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP COLUMN "vendorOrderCount"`);
    await queryRunner.query(`ALTER TABLE "users" ADD "mfaSecretEncrypted" text`);
    await queryRunner.query(`ALTER TABLE "users" ADD "mfaEnabledAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "users" ADD "mfaLastCounter" bigint`);
    await queryRunner.query(`ALTER TABLE "users" ADD "mfaRecoveryCodeHashes" text array`);
    await queryRunner.query(`ALTER TABLE "vendors" ADD "bankAccountUpdatedAt" TIMESTAMP WITH TIME ZONE`);
    await queryRunner.query(`ALTER TABLE "vendors" ADD "razorpayxContactId" character varying(40)`);
    await queryRunner.query(`ALTER TABLE "vendors" ADD "razorpayxFundAccountId" character varying(40)`);
    await queryRunner.query(`ALTER TABLE "vendors" ADD "courierPickupLocation" character varying(40)`);
    await queryRunner.query(`ALTER TABLE "product_variants" ADD "weightGrams" integer`);
    await queryRunner.query(`ALTER TABLE "product_variants" ADD "lengthCm" smallint`);
    await queryRunner.query(`ALTER TABLE "product_variants" ADD "breadthCm" smallint`);
    await queryRunner.query(`ALTER TABLE "product_variants" ADD "heightCm" smallint`);
    await queryRunner.query(`CREATE TYPE "public"."payouts_mode_enum" AS ENUM('manual', 'razorpayx')`);
    await queryRunner.query(`ALTER TABLE "payouts" ADD "mode" "public"."payouts_mode_enum" NOT NULL`);
    await queryRunner.query(`ALTER TABLE "payouts" ADD "providerPayoutId" character varying(40)`);
    await queryRunner.query(`ALTER TABLE "payouts" ADD "failureReason" character varying(300)`);
    await queryRunner.query(`ALTER TABLE "payouts" ADD "requestedById" uuid NOT NULL`);
    await queryRunner.query(`ALTER TYPE "public"."payouts_status_enum" ADD VALUE 'processing'`);
    await queryRunner.query(`ALTER TYPE "public"."payouts_status_enum" ADD VALUE 'failed'`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_73c7144469b0529f90a6d617c1" ON "payouts"  ("providerPayoutId") `);
    await queryRunner.query(`CREATE INDEX "IDX_3f32ee6d2385d9a8bc0cc92af5" ON "payouts"  ("status") `);
    await queryRunner.query(`CREATE INDEX "IDX_ed3107deaacbf95be5358b12d0" ON "payouts"  ("vendorId", "createdAt") `);
    await queryRunner.query(
      `ALTER TABLE "vendor_ledger_entries" ADD CONSTRAINT "FK_9cfb5615db6ddfbc1be6a658be6" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "shipments" ADD CONSTRAINT "FK_69bcd1f07ad755749a6f71abbcd" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "shipment_events" ADD CONSTRAINT "FK_e0d86c92942127971af5a1d9829" FOREIGN KEY ("shipmentId") REFERENCES "shipments"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "shipment_events" DROP CONSTRAINT "FK_e0d86c92942127971af5a1d9829"`);
    await queryRunner.query(`ALTER TABLE "shipments" DROP CONSTRAINT "FK_69bcd1f07ad755749a6f71abbcd"`);
    await queryRunner.query(`ALTER TABLE "vendor_ledger_entries" DROP CONSTRAINT "FK_9cfb5615db6ddfbc1be6a658be6"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_ed3107deaacbf95be5358b12d0"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_3f32ee6d2385d9a8bc0cc92af5"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_73c7144469b0529f90a6d617c1"`);
    await queryRunner.query(`CREATE TYPE "public"."payouts_status_enum_old" AS ENUM('pending', 'paid', 'cancelled')`);
    await queryRunner.query(
      `ALTER TABLE "payouts" ALTER COLUMN "status" TYPE "public"."payouts_status_enum_old" USING "status"::"text"::"public"."payouts_status_enum_old"`,
    );
    await queryRunner.query(`DROP TYPE "public"."payouts_status_enum"`);
    await queryRunner.query(`ALTER TYPE "public"."payouts_status_enum_old" RENAME TO "payouts_status_enum"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP COLUMN "requestedById"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP COLUMN "failureReason"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP COLUMN "providerPayoutId"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP COLUMN "mode"`);
    await queryRunner.query(`DROP TYPE "public"."payouts_mode_enum"`);
    await queryRunner.query(`ALTER TABLE "product_variants" DROP COLUMN "heightCm"`);
    await queryRunner.query(`ALTER TABLE "product_variants" DROP COLUMN "breadthCm"`);
    await queryRunner.query(`ALTER TABLE "product_variants" DROP COLUMN "lengthCm"`);
    await queryRunner.query(`ALTER TABLE "product_variants" DROP COLUMN "weightGrams"`);
    await queryRunner.query(`ALTER TABLE "vendors" DROP COLUMN "courierPickupLocation"`);
    await queryRunner.query(`ALTER TABLE "vendors" DROP COLUMN "razorpayxFundAccountId"`);
    await queryRunner.query(`ALTER TABLE "vendors" DROP COLUMN "razorpayxContactId"`);
    await queryRunner.query(`ALTER TABLE "vendors" DROP COLUMN "bankAccountUpdatedAt"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "mfaRecoveryCodeHashes"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "mfaLastCounter"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "mfaEnabledAt"`);
    await queryRunner.query(`ALTER TABLE "users" DROP COLUMN "mfaSecretEncrypted"`);
    await queryRunner.query(`ALTER TABLE "payouts" ADD "vendorOrderCount" integer NOT NULL`);
    await queryRunner.query(`ALTER TABLE "payouts" ADD "createdById" uuid NOT NULL`);
    await queryRunner.query(`ALTER TABLE "vendor_orders" ADD "payoutId" uuid`);
    await queryRunner.query(`DROP INDEX "public"."IDX_3fc8b3eeab38f30d6f49102f87"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_34365d7c50a3c5442d5d0b3a48"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_0dcc068a4dbdf0951c7f4dd7a6"`);
    await queryRunner.query(`DROP TABLE "uploads"`);
    await queryRunner.query(`DROP TYPE "public"."uploads_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_3b41e0a18a677b5cd0e303a8a6"`);
    await queryRunner.query(`DROP TABLE "shipment_events"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_6921250a00007acbba70022822"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_69bcd1f07ad755749a6f71abbc"`);
    await queryRunner.query(`DROP TABLE "shipments"`);
    await queryRunner.query(`DROP TYPE "public"."shipments_status_enum"`);
    await queryRunner.query(`DROP TABLE "webhook_events"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_477b586000c4dd57c125855866"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_43a2f4759be546b0876c52e075"`);
    await queryRunner.query(`DROP TABLE "vendor_ledger_entries"`);
    await queryRunner.query(`DROP TYPE "public"."vendor_ledger_entries_type_enum"`);
    await queryRunner.query(`CREATE INDEX "IDX_2c7a8f7dc54ed45db900cc2875" ON "payouts" USING btree ("vendorId") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_9f4776292b591183012124dfae" ON "vendor_orders" USING btree ("payoutId") `,
    );
  }
}

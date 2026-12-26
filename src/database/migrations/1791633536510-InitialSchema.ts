import { MigrationInterface, QueryRunner } from 'typeorm';

export class InitialSchema1791633536510 implements MigrationInterface {
  name = 'InitialSchema1791633536510';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."users_role_enum" AS ENUM('customer', 'vendor', 'support', 'admin', 'super_admin')`,
    );
    await queryRunner.query(`CREATE TYPE "public"."users_status_enum" AS ENUM('active', 'suspended', 'deleted')`);
    await queryRunner.query(
      `CREATE TABLE "users" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "email" character varying(254) NOT NULL, "passwordHash" character varying(255) NOT NULL, "firstName" character varying(80) NOT NULL, "lastName" character varying(80), "phone" character varying(20), "avatarUrl" character varying(512), "role" "public"."users_role_enum" NOT NULL DEFAULT 'customer', "status" "public"."users_status_enum" NOT NULL DEFAULT 'active', "emailVerifiedAt" TIMESTAMP WITH TIME ZONE, "failedLoginAttempts" integer NOT NULL DEFAULT '0', "lockedUntil" TIMESTAMP WITH TIME ZONE, "lastLoginAt" TIMESTAMP WITH TIME ZONE, "passwordChangedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_a3ffb1c0c8416b9fc6f907b7433" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_97672ac88f789774dd47f7c8be" ON "users"  ("email") `);
    await queryRunner.query(`CREATE INDEX "IDX_ace513fa30d485cfd25c11a9e4" ON "users"  ("role") `);
    await queryRunner.query(
      `CREATE TABLE "addresses" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "label" character varying(30) NOT NULL DEFAULT 'home', "fullName" character varying(120) NOT NULL, "phone" character varying(20) NOT NULL, "alternatePhone" character varying(20), "line1" character varying(200) NOT NULL, "line2" character varying(200), "landmark" character varying(120), "city" character varying(100) NOT NULL, "state" character varying(100) NOT NULL, "postalCode" character varying(12) NOT NULL, "country" character(2) NOT NULL DEFAULT 'IN', "isDefault" boolean NOT NULL DEFAULT false, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_745d8f43d3af10ab8247465e450" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_95c93a584de49f0b0e13f75363" ON "addresses"  ("userId") `);
    await queryRunner.query(
      `CREATE TABLE "audit_logs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "actorId" uuid, "actorRole" character varying(20), "action" character varying(80) NOT NULL, "entityType" character varying(40), "entityId" character varying(64), "metadata" jsonb NOT NULL DEFAULT '{}', "ip" character varying(45), "requestId" character varying(64), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_1bb179d048bbc581caa3b013439" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_2dc33f7f3c22e2e7badafca1d1" ON "audit_logs"  ("actorId") `);
    await queryRunner.query(`CREATE INDEX "IDX_cee5459245f652b75eb2759b4c" ON "audit_logs"  ("action") `);
    await queryRunner.query(`CREATE INDEX "IDX_f23279fad63453147a8efb46cf" ON "audit_logs"  ("entityId") `);
    await queryRunner.query(`CREATE INDEX "IDX_c69efb19bf127c97e6740ad530" ON "audit_logs"  ("createdAt") `);
    await queryRunner.query(
      `CREATE TABLE "sessions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "refreshTokenHash" character(64) NOT NULL, "previousTokenHash" character(64), "rotatedAt" TIMESTAMP WITH TIME ZONE, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "revokedAt" TIMESTAMP WITH TIME ZONE, "revokedReason" character varying(40), "ip" character varying(45), "userAgent" character varying(255), "lastUsedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_3238ef96f18b355b671619111bc" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_57de40bc620f456c7311aa3a1e" ON "sessions"  ("userId") `);
    await queryRunner.query(
      `CREATE TYPE "public"."user_tokens_type_enum" AS ENUM('password_reset', 'email_verification')`,
    );
    await queryRunner.query(
      `CREATE TABLE "user_tokens" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "type" "public"."user_tokens_type_enum" NOT NULL, "tokenHash" character(64) NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "usedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_63764db9d9aaa4af33e07b2f4bf" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_92ce9a299624e4c4ffd99b645b" ON "user_tokens"  ("userId") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_b848ddeb21c22ecee6a867e9ae" ON "user_tokens"  ("tokenHash") `);
    await queryRunner.query(
      `CREATE TYPE "public"."vendors_status_enum" AS ENUM('pending', 'approved', 'rejected', 'suspended')`,
    );
    await queryRunner.query(
      `CREATE TABLE "vendors" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "ownerId" uuid NOT NULL, "storeName" character varying(120) NOT NULL, "slug" character varying(100) NOT NULL, "description" text, "logoUrl" character varying(512), "bannerUrl" character varying(512), "contactEmail" character varying(254) NOT NULL, "contactPhone" character varying(20) NOT NULL, "address" jsonb NOT NULL, "gstin" character varying(15), "panEncrypted" text, "bankAccountEncrypted" text, "bankAccountLast4" character varying(4), "status" "public"."vendors_status_enum" NOT NULL DEFAULT 'pending', "statusReason" character varying(500), "commissionRate" numeric(5,2) NOT NULL, "approvedAt" TIMESTAMP WITH TIME ZONE, "approvedById" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "REL_7935eb16e7e5ca257ceaccfa7e" UNIQUE ("ownerId"), CONSTRAINT "PK_9c956c9797edfae5c6ddacc4e6e" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_7935eb16e7e5ca257ceaccfa7e" ON "vendors"  ("ownerId") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_7188425e2c26bcd0516fbbcd1b" ON "vendors"  ("slug") `);
    await queryRunner.query(`CREATE INDEX "IDX_06e56fe0ca221ef324f2227772" ON "vendors"  ("status") `);
    await queryRunner.query(
      `CREATE TABLE "categories" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying(80) NOT NULL, "slug" character varying(100) NOT NULL, "parentId" uuid, "imageUrl" character varying(512), "position" integer NOT NULL DEFAULT '0', "isActive" boolean NOT NULL DEFAULT true, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_24dbc6126a28ff948da33e97d3b" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_420d9f679d41281f282f5bc7d0" ON "categories"  ("slug") `);
    await queryRunner.query(`CREATE INDEX "IDX_9a6f051e66982b5f0318981bca" ON "categories"  ("parentId") `);
    await queryRunner.query(
      `CREATE TYPE "public"."products_status_enum" AS ENUM('draft', 'pending_review', 'active', 'rejected', 'archived')`,
    );
    await queryRunner.query(
      `INSERT INTO "typeorm_metadata"("database", "schema", "table", "type", "name", "value") VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        'mogo_test',
        'public',
        'products',
        'GENERATED_COLUMN',
        'searchVector',
        "setweight(to_tsvector('english', coalesce(\"name\", '')), 'A') || setweight(to_tsvector('english', coalesce(\"brand\", '')), 'B') || setweight(to_tsvector('english', coalesce(\"shortDescription\", '')), 'C')",
      ],
    );
    await queryRunner.query(
      `CREATE TABLE "products" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" uuid NOT NULL, "name" character varying(200) NOT NULL, "slug" character varying(100) NOT NULL, "description" text NOT NULL, "shortDescription" character varying(500) NOT NULL DEFAULT '', "categoryId" uuid NOT NULL, "tags" text array NOT NULL DEFAULT '{}', "brand" character varying(80), "images" jsonb NOT NULL DEFAULT '[]', "taxRate" numeric(5,2) NOT NULL DEFAULT '0', "status" "public"."products_status_enum" NOT NULL DEFAULT 'draft', "rejectionReason" character varying(500), "isFeatured" boolean NOT NULL DEFAULT false, "isNewArrival" boolean NOT NULL DEFAULT false, "isPopular" boolean NOT NULL DEFAULT false, "minPrice" bigint NOT NULL DEFAULT '0', "ratingAvg" numeric(2,1) NOT NULL DEFAULT '0', "ratingCount" integer NOT NULL DEFAULT '0', "soldCount" integer NOT NULL DEFAULT '0', "searchVector" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('english', coalesce("name", '')), 'A') || setweight(to_tsvector('english', coalesce("brand", '')), 'B') || setweight(to_tsvector('english', coalesce("shortDescription", '')), 'C')) STORED, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_0806c755e0aca124e67c0cf6d7d" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_464f927ae360106b783ed0b410" ON "products"  ("slug") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_2c2f080f9e0033975bfa718322" ON "products"  ("vendorId", "status", "updatedAt") `,
    );
    await queryRunner.query(`CREATE INDEX "IDX_58075ba759b7738eb2eac5a9af" ON "products"  ("status", "createdAt") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_d9f11e9d8ca26a312fda00060a" ON "products"  ("status", "categoryId", "minPrice") `,
    );
    await queryRunner.query(
      `CREATE TABLE "product_variants" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "productId" uuid NOT NULL, "vendorId" uuid NOT NULL, "sku" character varying(64) NOT NULL, "title" character varying(120) NOT NULL, "attributes" jsonb NOT NULL DEFAULT '{}', "price" bigint NOT NULL, "compareAtPrice" bigint, "stock" integer NOT NULL DEFAULT '0', "isActive" boolean NOT NULL DEFAULT true, "position" integer NOT NULL DEFAULT '0', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_47a8188bfa159729e6088fca2e4" UNIQUE ("vendorId", "sku"), CONSTRAINT "CHK_f540b6170d778e78b16945efda" CHECK ("stock" >= 0), CONSTRAINT "PK_281e3f2c55652d6a22c0aa59fd7" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_f515690c571a03400a9876600b" ON "product_variants"  ("productId") `);
    await queryRunner.query(
      `CREATE TABLE "cart_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "variantId" uuid NOT NULL, "quantity" integer NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_221b16181f99f5cb9db498e4f89" UNIQUE ("userId", "variantId"), CONSTRAINT "PK_6fccf5ec03c172d27a28a82928b" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_84e765378a5f03ad9900df3a9b" ON "cart_items"  ("userId") `);
    await queryRunner.query(`CREATE INDEX "IDX_5a27845bc2d79be6f1fa3d2c03" ON "cart_items"  ("variantId") `);
    await queryRunner.query(
      `CREATE TABLE "wishlist_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "productId" uuid NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_d461b3ed3990144aa6d5c45083b" UNIQUE ("userId", "productId"), CONSTRAINT "PK_0bd52924a97cda208ed2a07bd69" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_3167e7490f12ed329a36703d98" ON "wishlist_items"  ("userId") `);
    await queryRunner.query(
      `CREATE TABLE "blogs" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "title" character varying(200) NOT NULL, "slug" character varying(100) NOT NULL, "coverImageUrl" character varying(512), "excerpt" character varying(500) NOT NULL DEFAULT '', "content" text NOT NULL, "tags" text array NOT NULL DEFAULT '{}', "isPublished" boolean NOT NULL DEFAULT false, "publishedAt" TIMESTAMP WITH TIME ZONE, "authorId" uuid NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e113335f11c926da929a625f118" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_7b18faaddd461656ff66f32e2d" ON "blogs"  ("slug") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_06fb886df7f80e9e9287a19d69" ON "blogs"  ("isPublished", "publishedAt") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."blog_comments_status_enum" AS ENUM('pending', 'published', 'hidden')`,
    );
    await queryRunner.query(
      `CREATE TABLE "blog_comments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "blogId" uuid NOT NULL, "userId" uuid NOT NULL, "userName" character varying(100) NOT NULL, "comment" character varying(2000) NOT NULL, "status" "public"."blog_comments_status_enum" NOT NULL DEFAULT 'pending', "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_b478aaeecf38441a25739aa9610" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_166954a3340789682daf335b3f" ON "blog_comments"  ("userId") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_7a226446e6a0d9d36a567cca56" ON "blog_comments"  ("blogId", "status", "createdAt") `,
    );
    await queryRunner.query(
      `CREATE TABLE "banners" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "title" character varying(120) NOT NULL, "imageUrl" character varying(512) NOT NULL, "linkUrl" character varying(512), "placement" character varying(40) NOT NULL DEFAULT 'home', "position" integer NOT NULL DEFAULT '0', "isActive" boolean NOT NULL DEFAULT true, "startsAt" TIMESTAMP WITH TIME ZONE, "endsAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e9b186b959296fcb940790d31c3" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_3a90d4216cb9077490379669d5" ON "banners"  ("placement", "position") `);
    await queryRunner.query(
      `CREATE TABLE "enquiries" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "name" character varying(100) NOT NULL, "email" character varying(254) NOT NULL, "phone" character varying(20), "subject" character varying(150) NOT NULL DEFAULT '', "message" character varying(5000) NOT NULL, "status" character varying(20) NOT NULL DEFAULT 'new', "userId" uuid, "ip" character varying(45), "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_1516c8a887df94dc119a1db749e" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_deb5dafb33513eb516d189e300" ON "enquiries"  ("status") `);
    await queryRunner.query(`CREATE TYPE "public"."coupons_type_enum" AS ENUM('percentage', 'fixed')`);
    await queryRunner.query(
      `CREATE TABLE "coupons" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "code" character varying(40) NOT NULL, "description" character varying(255), "type" "public"."coupons_type_enum" NOT NULL, "value" bigint NOT NULL, "minOrderAmount" bigint NOT NULL DEFAULT '0', "maxDiscountAmount" bigint, "startsAt" TIMESTAMP WITH TIME ZONE, "endsAt" TIMESTAMP WITH TIME ZONE, "usageLimit" integer, "perUserLimit" integer DEFAULT '1', "usedCount" integer NOT NULL DEFAULT '0', "isActive" boolean NOT NULL DEFAULT true, "vendorId" uuid, "createdById" uuid, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_d7ea8864a0150183770f3e9a8cb" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_e025109230e82925843f2a14c4" ON "coupons"  ("code") `);
    await queryRunner.query(`CREATE INDEX "IDX_f204fd3f2e1f0ea4772d613877" ON "coupons"  ("vendorId") `);
    await queryRunner.query(
      `CREATE TABLE "coupon_redemptions" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "couponId" uuid NOT NULL, "userId" uuid NOT NULL, "orderId" uuid NOT NULL, "discountAmount" bigint NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_5086813ea980d21dbeb190ed0a7" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_eb006863ca6bbcdeb8ec948ee8" ON "coupon_redemptions"  ("orderId") `,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_5dc1ed1db4e367f0257ddaca3a" ON "coupon_redemptions"  ("couponId", "userId") `,
    );
    await queryRunner.query(
      `CREATE TABLE "browsing_history" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "userId" uuid NOT NULL, "productId" uuid NOT NULL, "viewedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_eea7385e9644ee4cab9d1ada034" UNIQUE ("userId", "productId"), CONSTRAINT "PK_143f6e45a089eceb65cd5f88d14" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_1715fa0ca7663067718705082d" ON "browsing_history"  ("viewedAt") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_68a8836a64752578f313deddc6" ON "browsing_history"  ("userId", "viewedAt") `,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."orders_status_enum" AS ENUM('pending_payment', 'placed', 'in_progress', 'completed', 'cancelled')`,
    );
    await queryRunner.query(`CREATE TYPE "public"."orders_paymentmethod_enum" AS ENUM('razorpay', 'cod')`);
    await queryRunner.query(
      `CREATE TYPE "public"."orders_paymentstatus_enum" AS ENUM('pending', 'paid', 'failed', 'refunded', 'partially_refunded')`,
    );
    await queryRunner.query(
      `CREATE TABLE "orders" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderNumber" character varying(32) NOT NULL, "userId" uuid NOT NULL, "status" "public"."orders_status_enum" NOT NULL, "paymentMethod" "public"."orders_paymentmethod_enum" NOT NULL, "paymentStatus" "public"."orders_paymentstatus_enum" NOT NULL DEFAULT 'pending', "currency" character(3) NOT NULL, "subtotal" bigint NOT NULL, "discountTotal" bigint NOT NULL, "taxTotal" bigint NOT NULL, "shippingTotal" bigint NOT NULL, "grandTotal" bigint NOT NULL, "pricesIncludeTax" boolean NOT NULL, "couponId" uuid, "couponCode" character varying(40), "shippingAddress" jsonb NOT NULL, "contactEmail" character varying(254) NOT NULL, "notes" character varying(500), "paymentDueAt" TIMESTAMP WITH TIME ZONE, "placedAt" TIMESTAMP WITH TIME ZONE, "cancelledAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_710e2d4957aa5878dfe94e4ac2f" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_59b0c3b34ea0fa5562342f2414" ON "orders"  ("orderNumber") `);
    await queryRunner.query(`CREATE INDEX "IDX_775c9f06fc27ae3ff8fb26f2c4" ON "orders"  ("status") `);
    await queryRunner.query(`CREATE INDEX "IDX_01b20118a3f640214e7a8a6b29" ON "orders"  ("paymentStatus") `);
    await queryRunner.query(`CREATE INDEX "IDX_dbfd22c8f2af10f7688bc22837" ON "orders"  ("paymentDueAt") `);
    await queryRunner.query(`CREATE INDEX "IDX_30e6836e8539f85bfc47198067" ON "orders"  ("userId", "createdAt") `);
    await queryRunner.query(
      `CREATE TYPE "public"."vendor_orders_status_enum" AS ENUM('awaiting_payment', 'pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'returned')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."vendor_orders_refundstatus_enum" AS ENUM('none', 'pending', 'processed', 'failed')`,
    );
    await queryRunner.query(
      `CREATE TABLE "vendor_orders" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorOrderNumber" character varying(40) NOT NULL, "orderId" uuid NOT NULL, "vendorId" uuid NOT NULL, "status" "public"."vendor_orders_status_enum" NOT NULL, "subtotal" bigint NOT NULL, "platformDiscount" bigint NOT NULL DEFAULT '0', "vendorDiscount" bigint NOT NULL DEFAULT '0', "taxTotal" bigint NOT NULL, "shippingTotal" bigint NOT NULL, "total" bigint NOT NULL, "commissionRate" numeric(5,2) NOT NULL, "commissionAmount" bigint NOT NULL, "vendorEarning" bigint NOT NULL, "refundStatus" "public"."vendor_orders_refundstatus_enum" NOT NULL DEFAULT 'none', "refundAmount" bigint NOT NULL DEFAULT '0', "refundReference" character varying(100), "carrier" character varying(80), "trackingNumber" character varying(100), "deliveredAt" TIMESTAMP WITH TIME ZONE, "cancelledAt" TIMESTAMP WITH TIME ZONE, "cancelReason" character varying(500), "payoutId" uuid, "version" integer NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_7abcbaa3930fd9d95675e967de9" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_f706ab8f0ef54c866570502b45" ON "vendor_orders"  ("vendorOrderNumber") `,
    );
    await queryRunner.query(`CREATE INDEX "IDX_9f3758ba3f976c309786dd3979" ON "vendor_orders"  ("orderId") `);
    await queryRunner.query(`CREATE INDEX "IDX_9f4776292b591183012124dfae" ON "vendor_orders"  ("payoutId") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_b0f017ddfc82e4e27af2c5bdc7" ON "vendor_orders"  ("vendorId", "status", "createdAt") `,
    );
    await queryRunner.query(
      `CREATE TABLE "order_items" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorOrderId" uuid NOT NULL, "productId" uuid NOT NULL, "variantId" uuid NOT NULL, "variantSku" character varying(64) NOT NULL, "productName" character varying(200) NOT NULL, "variantTitle" character varying(120) NOT NULL, "imageUrl" character varying(512), "unitPrice" bigint NOT NULL, "quantity" integer NOT NULL, "taxRate" numeric(5,2) NOT NULL, "taxAmount" bigint NOT NULL, "discountAmount" bigint NOT NULL, "lineTotal" bigint NOT NULL, CONSTRAINT "PK_005269d8574e6fac0493715c308" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_c02bf33d7b278c08db4d82db46" ON "order_items"  ("vendorOrderId") `);
    await queryRunner.query(`CREATE INDEX "IDX_cdb99c05982d5191ac8465ac01" ON "order_items"  ("productId") `);
    await queryRunner.query(
      `CREATE TYPE "public"."order_status_history_fromstatus_enum" AS ENUM('awaiting_payment', 'pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'returned')`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."order_status_history_tostatus_enum" AS ENUM('awaiting_payment', 'pending', 'confirmed', 'processing', 'shipped', 'out_for_delivery', 'delivered', 'cancelled', 'returned')`,
    );
    await queryRunner.query(
      `CREATE TABLE "order_status_history" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorOrderId" uuid NOT NULL, "fromStatus" "public"."order_status_history_fromstatus_enum", "toStatus" "public"."order_status_history_tostatus_enum" NOT NULL, "note" character varying(500), "changedById" uuid, "changedByRole" character varying(20) NOT NULL, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_e6c66d853f155531985fc4f6ec8" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_0745dc4f7edad638a16b1335b5" ON "order_status_history"  ("vendorOrderId") `,
    );
    await queryRunner.query(`CREATE TYPE "public"."payments_status_enum" AS ENUM('created', 'captured', 'failed')`);
    await queryRunner.query(
      `CREATE TABLE "payments" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "orderId" uuid NOT NULL, "provider" character varying(20) NOT NULL, "providerOrderId" character varying(64) NOT NULL, "providerPaymentId" character varying(64), "amount" bigint NOT NULL, "currency" character(3) NOT NULL, "status" "public"."payments_status_enum" NOT NULL DEFAULT 'created', "failureReason" character varying(255), "capturedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_197ab7af18c93fbb0c9b28b4a59" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_af929a5f2a400fdb6913b4967e" ON "payments"  ("orderId") `);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_159e7c298446ff3e15c25b5091" ON "payments"  ("providerOrderId") `);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_50d2f08323fc3531369f2f4184" ON "payments"  ("providerPaymentId") `,
    );
    await queryRunner.query(`CREATE TYPE "public"."payouts_status_enum" AS ENUM('pending', 'paid', 'cancelled')`);
    await queryRunner.query(
      `CREATE TABLE "payouts" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "vendorId" uuid NOT NULL, "amount" bigint NOT NULL, "currency" character(3) NOT NULL, "vendorOrderCount" integer NOT NULL, "status" "public"."payouts_status_enum" NOT NULL DEFAULT 'pending', "reference" character varying(100), "note" character varying(500), "createdById" uuid NOT NULL, "paidAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_76855dc4f0a6c18c72eea302e87" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_2c7a8f7dc54ed45db900cc2875" ON "payouts"  ("vendorId") `);
    await queryRunner.query(`CREATE TYPE "public"."reviews_status_enum" AS ENUM('pending', 'published', 'hidden')`);
    await queryRunner.query(
      `CREATE TABLE "reviews" ("id" uuid NOT NULL DEFAULT uuid_generate_v4(), "productId" uuid NOT NULL, "vendorId" uuid NOT NULL, "userId" uuid NOT NULL, "userName" character varying(100) NOT NULL, "rating" smallint NOT NULL, "title" character varying(120) NOT NULL DEFAULT '', "comment" character varying(3000) NOT NULL, "images" jsonb NOT NULL DEFAULT '[]', "isVerifiedPurchase" boolean NOT NULL DEFAULT true, "status" "public"."reviews_status_enum" NOT NULL DEFAULT 'published', "vendorReply" character varying(2000), "vendorRepliedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_9007ffba411fd471dfe233dabfb" UNIQUE ("productId", "userId"), CONSTRAINT "CHK_bea169942fbb3b86a5dc5df8f3" CHECK ("rating" BETWEEN 1 AND 5), CONSTRAINT "PK_231ae565c273ee700b283f15c1d" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(`CREATE INDEX "IDX_12a0f887b44bb8a6107c02dbb0" ON "reviews"  ("vendorId") `);
    await queryRunner.query(`CREATE INDEX "IDX_7ed5659e7139fc8bc039198cc1" ON "reviews"  ("userId") `);
    await queryRunner.query(
      `CREATE INDEX "IDX_68ef47b366056c66a78d7c7681" ON "reviews"  ("productId", "status", "createdAt") `,
    );
    await queryRunner.query(
      `ALTER TABLE "addresses" ADD CONSTRAINT "FK_95c93a584de49f0b0e13f753630" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "sessions" ADD CONSTRAINT "FK_57de40bc620f456c7311aa3a1e6" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "user_tokens" ADD CONSTRAINT "FK_92ce9a299624e4c4ffd99b645b6" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "vendors" ADD CONSTRAINT "FK_7935eb16e7e5ca257ceaccfa7e3" FOREIGN KEY ("ownerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "categories" ADD CONSTRAINT "FK_9a6f051e66982b5f0318981bcaa" FOREIGN KEY ("parentId") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "products" ADD CONSTRAINT "FK_6b00af9e9c38a1673f594de74f4" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "products" ADD CONSTRAINT "FK_ff56834e735fa78a15d0cf21926" FOREIGN KEY ("categoryId") REFERENCES "categories"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "product_variants" ADD CONSTRAINT "FK_f515690c571a03400a9876600b5" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "cart_items" ADD CONSTRAINT "FK_84e765378a5f03ad9900df3a9ba" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "cart_items" ADD CONSTRAINT "FK_5a27845bc2d79be6f1fa3d2c036" FOREIGN KEY ("variantId") REFERENCES "product_variants"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "wishlist_items" ADD CONSTRAINT "FK_3167e7490f12ed329a36703d980" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "wishlist_items" ADD CONSTRAINT "FK_485ece8ab9b569d1c560144aa25" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "blog_comments" ADD CONSTRAINT "FK_c5841a0dd900a8e78146810d909" FOREIGN KEY ("blogId") REFERENCES "blogs"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "blog_comments" ADD CONSTRAINT "FK_166954a3340789682daf335b3f4" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "coupons" ADD CONSTRAINT "FK_f204fd3f2e1f0ea4772d6138776" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "coupon_redemptions" ADD CONSTRAINT "FK_26b8ad24ace2974b2b6c2047d3a" FOREIGN KEY ("couponId") REFERENCES "coupons"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "browsing_history" ADD CONSTRAINT "FK_070f96fdc9e1489c248c6b90808" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "browsing_history" ADD CONSTRAINT "FK_158e8a43c1243b3817f1b097be9" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "orders" ADD CONSTRAINT "FK_151b79a83ba240b0cb31b2302d1" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "vendor_orders" ADD CONSTRAINT "FK_9f3758ba3f976c309786dd39795" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "vendor_orders" ADD CONSTRAINT "FK_bb28b1afc5a9680a530adc1e4c2" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "order_items" ADD CONSTRAINT "FK_c02bf33d7b278c08db4d82db46f" FOREIGN KEY ("vendorOrderId") REFERENCES "vendor_orders"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "payments" ADD CONSTRAINT "FK_af929a5f2a400fdb6913b4967e1" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "payouts" ADD CONSTRAINT "FK_2c7a8f7dc54ed45db900cc28757" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE RESTRICT ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "reviews" ADD CONSTRAINT "FK_a6b3c434392f5d10ec171043666" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "reviews" ADD CONSTRAINT "FK_7ed5659e7139fc8bc039198cc1f" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "reviews" DROP CONSTRAINT "FK_7ed5659e7139fc8bc039198cc1f"`);
    await queryRunner.query(`ALTER TABLE "reviews" DROP CONSTRAINT "FK_a6b3c434392f5d10ec171043666"`);
    await queryRunner.query(`ALTER TABLE "payouts" DROP CONSTRAINT "FK_2c7a8f7dc54ed45db900cc28757"`);
    await queryRunner.query(`ALTER TABLE "payments" DROP CONSTRAINT "FK_af929a5f2a400fdb6913b4967e1"`);
    await queryRunner.query(`ALTER TABLE "order_items" DROP CONSTRAINT "FK_c02bf33d7b278c08db4d82db46f"`);
    await queryRunner.query(`ALTER TABLE "vendor_orders" DROP CONSTRAINT "FK_bb28b1afc5a9680a530adc1e4c2"`);
    await queryRunner.query(`ALTER TABLE "vendor_orders" DROP CONSTRAINT "FK_9f3758ba3f976c309786dd39795"`);
    await queryRunner.query(`ALTER TABLE "orders" DROP CONSTRAINT "FK_151b79a83ba240b0cb31b2302d1"`);
    await queryRunner.query(`ALTER TABLE "browsing_history" DROP CONSTRAINT "FK_158e8a43c1243b3817f1b097be9"`);
    await queryRunner.query(`ALTER TABLE "browsing_history" DROP CONSTRAINT "FK_070f96fdc9e1489c248c6b90808"`);
    await queryRunner.query(`ALTER TABLE "coupon_redemptions" DROP CONSTRAINT "FK_26b8ad24ace2974b2b6c2047d3a"`);
    await queryRunner.query(`ALTER TABLE "coupons" DROP CONSTRAINT "FK_f204fd3f2e1f0ea4772d6138776"`);
    await queryRunner.query(`ALTER TABLE "blog_comments" DROP CONSTRAINT "FK_166954a3340789682daf335b3f4"`);
    await queryRunner.query(`ALTER TABLE "blog_comments" DROP CONSTRAINT "FK_c5841a0dd900a8e78146810d909"`);
    await queryRunner.query(`ALTER TABLE "wishlist_items" DROP CONSTRAINT "FK_485ece8ab9b569d1c560144aa25"`);
    await queryRunner.query(`ALTER TABLE "wishlist_items" DROP CONSTRAINT "FK_3167e7490f12ed329a36703d980"`);
    await queryRunner.query(`ALTER TABLE "cart_items" DROP CONSTRAINT "FK_5a27845bc2d79be6f1fa3d2c036"`);
    await queryRunner.query(`ALTER TABLE "cart_items" DROP CONSTRAINT "FK_84e765378a5f03ad9900df3a9ba"`);
    await queryRunner.query(`ALTER TABLE "product_variants" DROP CONSTRAINT "FK_f515690c571a03400a9876600b5"`);
    await queryRunner.query(`ALTER TABLE "products" DROP CONSTRAINT "FK_ff56834e735fa78a15d0cf21926"`);
    await queryRunner.query(`ALTER TABLE "products" DROP CONSTRAINT "FK_6b00af9e9c38a1673f594de74f4"`);
    await queryRunner.query(`ALTER TABLE "categories" DROP CONSTRAINT "FK_9a6f051e66982b5f0318981bcaa"`);
    await queryRunner.query(`ALTER TABLE "vendors" DROP CONSTRAINT "FK_7935eb16e7e5ca257ceaccfa7e3"`);
    await queryRunner.query(`ALTER TABLE "user_tokens" DROP CONSTRAINT "FK_92ce9a299624e4c4ffd99b645b6"`);
    await queryRunner.query(`ALTER TABLE "sessions" DROP CONSTRAINT "FK_57de40bc620f456c7311aa3a1e6"`);
    await queryRunner.query(`ALTER TABLE "addresses" DROP CONSTRAINT "FK_95c93a584de49f0b0e13f753630"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_68ef47b366056c66a78d7c7681"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_7ed5659e7139fc8bc039198cc1"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_12a0f887b44bb8a6107c02dbb0"`);
    await queryRunner.query(`DROP TABLE "reviews"`);
    await queryRunner.query(`DROP TYPE "public"."reviews_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_2c7a8f7dc54ed45db900cc2875"`);
    await queryRunner.query(`DROP TABLE "payouts"`);
    await queryRunner.query(`DROP TYPE "public"."payouts_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_50d2f08323fc3531369f2f4184"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_159e7c298446ff3e15c25b5091"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_af929a5f2a400fdb6913b4967e"`);
    await queryRunner.query(`DROP TABLE "payments"`);
    await queryRunner.query(`DROP TYPE "public"."payments_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_0745dc4f7edad638a16b1335b5"`);
    await queryRunner.query(`DROP TABLE "order_status_history"`);
    await queryRunner.query(`DROP TYPE "public"."order_status_history_tostatus_enum"`);
    await queryRunner.query(`DROP TYPE "public"."order_status_history_fromstatus_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_cdb99c05982d5191ac8465ac01"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_c02bf33d7b278c08db4d82db46"`);
    await queryRunner.query(`DROP TABLE "order_items"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_b0f017ddfc82e4e27af2c5bdc7"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_9f4776292b591183012124dfae"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_9f3758ba3f976c309786dd3979"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_f706ab8f0ef54c866570502b45"`);
    await queryRunner.query(`DROP TABLE "vendor_orders"`);
    await queryRunner.query(`DROP TYPE "public"."vendor_orders_refundstatus_enum"`);
    await queryRunner.query(`DROP TYPE "public"."vendor_orders_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_30e6836e8539f85bfc47198067"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_dbfd22c8f2af10f7688bc22837"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_01b20118a3f640214e7a8a6b29"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_775c9f06fc27ae3ff8fb26f2c4"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_59b0c3b34ea0fa5562342f2414"`);
    await queryRunner.query(`DROP TABLE "orders"`);
    await queryRunner.query(`DROP TYPE "public"."orders_paymentstatus_enum"`);
    await queryRunner.query(`DROP TYPE "public"."orders_paymentmethod_enum"`);
    await queryRunner.query(`DROP TYPE "public"."orders_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_68a8836a64752578f313deddc6"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_1715fa0ca7663067718705082d"`);
    await queryRunner.query(`DROP TABLE "browsing_history"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_5dc1ed1db4e367f0257ddaca3a"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_eb006863ca6bbcdeb8ec948ee8"`);
    await queryRunner.query(`DROP TABLE "coupon_redemptions"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_f204fd3f2e1f0ea4772d613877"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_e025109230e82925843f2a14c4"`);
    await queryRunner.query(`DROP TABLE "coupons"`);
    await queryRunner.query(`DROP TYPE "public"."coupons_type_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_deb5dafb33513eb516d189e300"`);
    await queryRunner.query(`DROP TABLE "enquiries"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_3a90d4216cb9077490379669d5"`);
    await queryRunner.query(`DROP TABLE "banners"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_7a226446e6a0d9d36a567cca56"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_166954a3340789682daf335b3f"`);
    await queryRunner.query(`DROP TABLE "blog_comments"`);
    await queryRunner.query(`DROP TYPE "public"."blog_comments_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_06fb886df7f80e9e9287a19d69"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_7b18faaddd461656ff66f32e2d"`);
    await queryRunner.query(`DROP TABLE "blogs"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_3167e7490f12ed329a36703d98"`);
    await queryRunner.query(`DROP TABLE "wishlist_items"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_5a27845bc2d79be6f1fa3d2c03"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_84e765378a5f03ad9900df3a9b"`);
    await queryRunner.query(`DROP TABLE "cart_items"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_f515690c571a03400a9876600b"`);
    await queryRunner.query(`DROP TABLE "product_variants"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_d9f11e9d8ca26a312fda00060a"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_58075ba759b7738eb2eac5a9af"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_2c2f080f9e0033975bfa718322"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_464f927ae360106b783ed0b410"`);
    await queryRunner.query(`DROP TABLE "products"`);
    await queryRunner.query(
      `DELETE FROM "typeorm_metadata" WHERE "type" = $1 AND "name" = $2 AND "database" = $3 AND "schema" = $4 AND "table" = $5`,
      ['GENERATED_COLUMN', 'searchVector', 'mogo_test', 'public', 'products'],
    );
    await queryRunner.query(`DROP TYPE "public"."products_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_9a6f051e66982b5f0318981bca"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_420d9f679d41281f282f5bc7d0"`);
    await queryRunner.query(`DROP TABLE "categories"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_06e56fe0ca221ef324f2227772"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_7188425e2c26bcd0516fbbcd1b"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_7935eb16e7e5ca257ceaccfa7e"`);
    await queryRunner.query(`DROP TABLE "vendors"`);
    await queryRunner.query(`DROP TYPE "public"."vendors_status_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_b848ddeb21c22ecee6a867e9ae"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_92ce9a299624e4c4ffd99b645b"`);
    await queryRunner.query(`DROP TABLE "user_tokens"`);
    await queryRunner.query(`DROP TYPE "public"."user_tokens_type_enum"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_57de40bc620f456c7311aa3a1e"`);
    await queryRunner.query(`DROP TABLE "sessions"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_c69efb19bf127c97e6740ad530"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_f23279fad63453147a8efb46cf"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_cee5459245f652b75eb2759b4c"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_2dc33f7f3c22e2e7badafca1d1"`);
    await queryRunner.query(`DROP TABLE "audit_logs"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_95c93a584de49f0b0e13f75363"`);
    await queryRunner.query(`DROP TABLE "addresses"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_ace513fa30d485cfd25c11a9e4"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_97672ac88f789774dd47f7c8be"`);
    await queryRunner.query(`DROP TABLE "users"`);
    await queryRunner.query(`DROP TYPE "public"."users_status_enum"`);
    await queryRunner.query(`DROP TYPE "public"."users_role_enum"`);
  }
}

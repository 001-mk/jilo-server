import { neonDnsOptions } from './neon-dns.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TlsOptions } from 'node:tls';
import type { DataSourceOptions } from 'typeorm';
import type { AppConfig } from '../config/configuration.js';
import { Address } from '../modules/addresses/address.entity.js';
import { AuditLog } from '../modules/audit/audit-log.entity.js';
import { Session } from '../modules/auth/entities/session.entity.js';
import { UserToken } from '../modules/auth/entities/user-token.entity.js';
import { CartItem } from '../modules/cart/entities/cart-item.entity.js';
import { WishlistItem } from '../modules/cart/entities/wishlist-item.entity.js';
import { Category } from '../modules/catalog/entities/category.entity.js';
import { ProductVariant } from '../modules/catalog/entities/product-variant.entity.js';
import { Product } from '../modules/catalog/entities/product.entity.js';
import { Banner, Blog, BlogComment, Enquiry } from '../modules/content/content.entities.js';
import { CouponRedemption } from '../modules/coupons/coupon-redemption.entity.js';
import { Coupon } from '../modules/coupons/coupon.entity.js';
import { BrowsingHistory } from '../modules/history/browsing-history.entity.js';
import { OrderItem } from '../modules/orders/entities/order-item.entity.js';
import { OrderStatusHistory } from '../modules/orders/entities/order-status-history.entity.js';
import { Order } from '../modules/orders/entities/order.entity.js';
import { VendorOrder } from '../modules/orders/entities/vendor-order.entity.js';
import { Payment } from '../modules/payments/payment.entity.js';
import { LedgerEntry } from '../modules/finance/ledger-entry.entity.js';
import { Payout } from '../modules/finance/payout.entity.js';
import { WebhookEvent } from '../modules/infra/webhook-event.entity.js';
import { EmailSuppression } from '../modules/mail/email-suppression.entity.js';
import { Shipment, ShipmentEvent } from '../modules/shipping/shipment.entity.js';
import { Upload } from '../modules/uploads/upload.entity.js';
import { Review } from '../modules/reviews/review.entity.js';
import { User } from '../modules/users/entities/user.entity.js';
import { Vendor } from '../modules/vendors/vendor.entity.js';
import { Notification } from '../modules/notifications/notification.entity.js';
import { TaxDocument } from '../modules/orders/invoices/tax-document.entity.js';
import { ReturnRequest } from '../modules/orders/returns/return-request.entity.js';
import { ProductQuestion } from '../modules/questions/product-question.entity.js';

export const ENTITIES = [
  ReturnRequest,
  TaxDocument,
  Notification,
  ProductQuestion,
  // identity
  User,
  Session,
  UserToken,
  Address,
  // marketplace
  Vendor,
  Category,
  Product,
  ProductVariant,
  Review,
  // shopping
  CartItem,
  WishlistItem,
  BrowsingHistory,
  Coupon,
  CouponRedemption,
  // orders & money
  Order,
  VendorOrder,
  OrderItem,
  OrderStatusHistory,
  Payment,
  Payout,
  LedgerEntry,
  Shipment,
  ShipmentEvent,
  // content & ops
  Blog,
  BlogComment,
  Banner,
  Enquiry,
  AuditLog,
  Upload,
  WebhookEvent,
  EmailSuppression,
];

const here = dirname(fileURLToPath(import.meta.url));

/**
 * TLS settings for pg. With a CA file (managed Postgres such as Aiven), the server certificate and
 * hostname are verified. The URL's own ssl parameters are removed in that case, because pg lets
 * URL parameters override these options (and `sslmode=require` would silently skip verification).
 */
export function postgresConnection(postgres: AppConfig['postgres']): { url: string; ssl: TlsOptions | false } {
  if (postgres.sslCaPath) {
    const url = new URL(postgres.url);
    for (const param of ['sslmode', 'uselibpqcompat', 'sslrootcert', 'sslcert', 'sslkey', 'ssl']) {
      url.searchParams.delete(param);
    }
    return { url: url.toString(), ssl: { ca: readFileSync(postgres.sslCaPath, 'utf8'), rejectUnauthorized: true } };
  }
  return {
    url: postgres.url,
    ssl: postgres.ssl ? { rejectUnauthorized: postgres.sslRejectUnauthorized } : false,
  };
}

/** Shared by the Nest app and the TypeORM migration CLI (data-source.ts). */
export function typeOrmOptions(
  postgres: AppConfig['postgres'],
  serverless = false,
  dnsFallback = false,
): DataSourceOptions {
  const url = new URL(postgres.url);
  return {
    type: 'postgres',
    ...postgresConnection(postgres),
    entities: ENTITIES,
    migrations: [join(here, 'migrations', '*.js')],
    migrationsTableName: 'typeorm_migrations',
    synchronize: postgres.synchronize,
    logging: postgres.logging ? ['query', 'error'] : ['error'],
    extra: {
      // pg uses a separate client option for SCRAM channel binding.
      ...neonDnsOptions(url, dnsFallback),
      enableChannelBinding: url.searchParams.get('channel_binding') === 'require',
      // Each function instance has a separate pool. Release all idle clients between bursts.
      max: serverless ? Math.min(2, postgres.poolMax) : postgres.poolMax,
      min: 0,
      // Allow the serverless listener to start before the storefront probe times out.
      connectionTimeoutMillis: serverless ? 3_000 : 15_000,
      idleTimeoutMillis: serverless ? 5_000 : 30_000,
      keepAlive: true,
      // Kill runaway queries and abandoned transactions instead of letting them hold locks.
      statement_timeout: 15_000,
      idle_in_transaction_session_timeout: 30_000,
      application_name: 'mogo-api',
    },
  };
}

import { Module, RequestMethod } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { IncomingMessage } from 'node:http';
import { LoggerModule } from 'nestjs-pino';
import { AllExceptionsFilter } from './common/filters/all-exceptions.filter.js';
import { configuration, type AppConfig } from './config/configuration.js';
import { createApiDataSource } from './database/startup.js';
import { typeOrmOptions } from './database/typeorm.config.js';
import { AddressesModule } from './modules/addresses/addresses.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { CsrfGuard } from './modules/auth/guards/csrf.guard.js';
import { JwtAuthGuard } from './modules/auth/guards/jwt-auth.guard.js';
import { RolesGuard } from './modules/auth/guards/roles.guard.js';
import { ChatModule } from './modules/chat/chat.module.js';
import { CartModule } from './modules/cart/cart.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { CloudflareModule } from './modules/cloudflare/cloudflare.module.js';
import { ContentModule } from './modules/content/content.module.js';
import { CouponsModule } from './modules/coupons/coupons.module.js';
import { DashboardModule } from './modules/dashboard/dashboard.module.js';
import { FinanceModule } from './modules/finance/finance.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { HistoryModule } from './modules/history/history.module.js';
import { CacheControlInterceptor } from './modules/infra/cache-control.js';
import { InfraModule } from './modules/infra/infra.module.js';
import { RedisThrottlerStorage } from './modules/infra/redis-throttler.storage.js';
import { RedisService } from './modules/infra/redis.service.js';
import { MailModule } from './modules/mail/mail.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { OperationsModule } from './modules/operations/operations.module.js';
import { TrustModule } from './modules/trust/trust.module.js';
import { StorefrontModule } from './modules/storefront/storefront.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { QuestionsModule } from './modules/questions/questions.module.js';
import { EngagementModule } from './modules/engagement/engagement.module.js';
import { AiModule } from './modules/ai/ai.module.js';
import { AccessModule, PermissionsGuard } from './modules/access/access.module.js';
import { LoyaltyModule } from './modules/loyalty/loyalty.module.js';
import { MessagingModule } from './modules/messaging/messaging.module.js';
import { AnalyticsModule } from './modules/analytics/analytics.module.js';
import { ReviewsModule } from './modules/reviews/reviews.module.js';
import { CourierModule } from './modules/shipping/courier.module.js';
import { ShippingModule } from './modules/shipping/shipping.module.js';
import { UploadsModule } from './modules/uploads/uploads.module.js';
import { UsersModule } from './modules/users/users.module.js';
import { VendorsModule } from './modules/vendors/vendors.module.js';
import { RequestsModule } from './modules/requests/requests.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, cache: true, load: [configuration] }),
    LoggerModule.forRootAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => ({
        forRoutes: [{ path: '*path', method: RequestMethod.ALL }],
        pinoHttp: {
          level: config.get('logLevel', { infer: true }),
          // Same id as the X-Request-Id header (Cloudflare Ray id when present).
          genReqId: (req: IncomingMessage & { requestId?: string }) => req.requestId ?? 'unknown',
          // Secrets never reach the logs.
          redact: {
            paths: [
              'req.headers.cookie',
              'req.headers.authorization',
              'req.headers["x-csrf-token"]',
              'req.headers["cf-turnstile-response"]',
              'req.headers["x-razorpay-signature"]',
              'req.headers["x-api-key"]',
              'res.headers["set-cookie"]',
            ],
            censor: '[redacted]',
          },
          autoLogging: { ignore: (req: IncomingMessage) => (req.url ?? '').includes('/health/') },
          // Only interactive local development needs the dev-only pretty printer.
          ...(config.get('env', { infer: true }) === 'development' && process.stdout.isTTY && !process.env.VERCEL
            ? { transport: { target: 'pino-pretty', options: { singleLine: true, translateTime: 'SYS:HH:MM:ss' } } }
            : {}),
        },
      }),
    }),
    InfraModule,
    // Per-IP default; sensitive routes set stricter @Throttle limits. Shared across instances via Redis.
    ThrottlerModule.forRootAsync({
      inject: [RedisService],
      useFactory: (redis: RedisService) => ({
        throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
        ...(redis.client ? { storage: new RedisThrottlerStorage(redis.client) } : {}),
      }),
    }),
    ScheduleModule.forRoot(),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      dataSourceFactory: createApiDataSource,
      useFactory: (config: ConfigService<AppConfig, true>) => ({
        ...typeOrmOptions(
          config.get('postgres', { infer: true }),
          process.env.VERCEL === '1',
          config.get('neonDnsFallback', { infer: true }),
        ),
        manualInitialization: true,
      }),
    }),

    AuditModule,
    NotificationsModule,
    AccessModule,
    LoyaltyModule,
    MessagingModule,
    MailModule,
    CloudflareModule,
    UploadsModule,
    OperationsModule,
    TrustModule,
    StorefrontModule,
    AuthModule,
    UsersModule,
    VendorsModule,
    RequestsModule,
    AddressesModule,
    CatalogModule,
    CartModule,
    CouponsModule,
    CourierModule,
    FinanceModule,
    OrdersModule,
    ShippingModule,
    ReviewsModule,
    QuestionsModule,
    ChatModule,
    EngagementModule,
    AiModule,
    AnalyticsModule,
    ContentModule,
    HistoryModule,
    DashboardModule,
    HealthModule,
  ],
  providers: [
    // Order matters: rate limit → authenticate → authorise → CSRF.
    { provide: APP_GUARD, useClass: ThrottlerGuard },
    { provide: APP_GUARD, useExisting: JwtAuthGuard },
    { provide: APP_GUARD, useExisting: RolesGuard },
    { provide: APP_GUARD, useExisting: PermissionsGuard },
    { provide: APP_GUARD, useExisting: CsrfGuard },
    { provide: APP_INTERCEPTOR, useClass: CacheControlInterceptor },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule {}

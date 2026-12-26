import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmetImport from 'helmet';
import { readFileSync } from 'node:fs';
import { Logger as PinoLogger } from 'nestjs-pino';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module.js';
import { cloudflareOnly, requestId } from './common/middleware.js';
import { configuration } from './config/configuration.js';
import { databaseStartup } from './database/startup.js';
import { CSRF_HEADER } from './modules/auth/guards/csrf.guard.js';
import { TRUSTED_PROXIES } from './modules/cloudflare/cloudflare-ips.js';
import { TURNSTILE_HEADER } from './modules/cloudflare/turnstile.guard.js';
import { HealthController } from './modules/health/health.module.js';
import { serverPage } from './modules/health/server-page.js';

// Helmet's CommonJS declarations wrap the callable ESM export in a default property.
function unwrapDefault<T extends object>(value: T | { default: T }): T {
  return 'default' in value ? value.default : value;
}

const helmet = unwrapDefault(helmetImport);

async function bootstrap() {
  try {
    process.loadEnvFile();
  } catch {
    // No .env file: rely on the real environment (containers, CI).
  }
  const vercel = process.env.VERCEL === '1';
  if (vercel) console.info('[Startup] Validating configuration');
  const config = configuration();
  const logger = new Logger('Bootstrap');

  // HTTPS at the origin: install a Cloudflare Origin CA certificate and set SSL mode "Full (strict)".
  const httpsOptions =
    config.tls.certPath && config.tls.keyPath
      ? {
          cert: readFileSync(config.tls.certPath),
          key: readFileSync(config.tls.keyPath),
          minVersion: 'TLSv1.2' as const,
        }
      : undefined;
  if (config.isProduction && !httpsOptions) {
    logger.warn(
      'TLS_CERT_PATH/TLS_KEY_PATH not set: make sure TLS terminates in front of this process (Cloudflare Tunnel or a local proxy).',
    );
  }

  if (vercel) console.info('[Startup] Creating Nest application');
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    httpsOptions,
    rawBody: true, // needed to verify Razorpay webhook signatures
    bufferLogs: true,
  });
  if (vercel) console.info('[Startup] Nest application created');
  app.useLogger(app.get(PinoLogger));

  // Slow-client (slowloris) protection; keep-alive longer than Cloudflare's idle reuse of origin connections.
  const server = app.getHttpServer() as import('node:http').Server;
  server.requestTimeout = 30_000;
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 75_000;

  // Real client IP: only Cloudflare edges (and local proxies) are trusted to set X-Forwarded-For.
  app.set('trust proxy', config.cloudflare.trustProxy ? TRUSTED_PROXIES : 'loopback');
  app.disable('x-powered-by');
  app.use(requestId);
  if (config.cloudflare.onlyAllowCloudflare) app.use(cloudflareOnly);

  app.use(
    helmet({
      // A JSON API never needs to load anything; Swagger UI (dev only) needs inline assets.
      contentSecurityPolicy: config.swaggerEnabled
        ? false
        : {
            directives: {
              defaultSrc: ["'none'"],
              frameAncestors: ["'none'"],
              baseUri: ["'none'"],
              formAction: ["'none'"],
            },
          },
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: { maxAge: 63_072_000, includeSubDomains: true, preload: true },
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '256kb' });
  app.useBodyParser('urlencoded', { limit: '64kb', extended: false });

  app.enableCors({
    origin: (origin, callback) => callback(null, !origin || config.corsOrigins.includes(origin)),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', CSRF_HEADER, TURNSTILE_HEADER, 'Idempotency-Key'],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });

  app.use(databaseStartup(app.get(DataSource), config.apiPrefix));
  const health = app.get(HealthController);
  app.getHttpAdapter().getInstance().get('/', serverPage(() => health.ready(), config.webAppUrl));
  app.setGlobalPrefix(config.apiPrefix);
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true, // strip properties without decorators (mass-assignment protection)
      forbidNonWhitelisted: true,
      forbidUnknownValues: true,
      transform: true,
      validationError: { target: false, value: false }, // never echo submitted values (e.g. passwords)
    }),
  );
  app.enableShutdownHooks();

  if (config.swaggerEnabled) {
    if (config.isProduction) logger.warn('Swagger is enabled in production');
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle(`${config.appName} API`)
        .setDescription('Multi-vendor marketplace API. Money amounts are integers in minor units (paise).')
        .setVersion('2.0')
        .addCookieAuth('mogo_at')
        .build(),
    );
    SwaggerModule.setup(`${config.apiPrefix}/docs`, app, document);
  }

  if (vercel) {
    console.info('[Startup] Starting HTTP listener');
    await app.listen(config.port);
    console.info('[Startup] HTTP listener ready');
  } else {
    await app.listen(config.port, '0.0.0.0');
  }
  app
    .get(PinoLogger)
    .log(
      `${config.appName} API listening on ${httpsOptions ? 'https' : 'http'}://0.0.0.0:${config.port}/${config.apiPrefix}`,
    );
}

void bootstrap();

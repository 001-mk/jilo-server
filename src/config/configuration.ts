import Joi from 'joi';

const secret = Joi.string().min(32);
const isProd = Joi.string().valid('production');

/**
 * Every environment variable the API reads. Validation fails fast at boot so a
 * misconfigured deployment never starts in an insecure state.
 */
const envSchema = Joi.object({
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),
  PORT: Joi.number().port().default(4000),
  API_PREFIX: Joi.string().default('api/v1'),
  APP_NAME: Joi.string().default('Mogo Marketplace'),
  // Printed on GST invoices as the e-commerce operator (the marketplace). Optional.
  LEGAL_NAME: Joi.string().allow('').default(''),
  PLATFORM_GSTIN: Joi.string()
    .allow('')
    .pattern(/^$|^[0-9]{2}[A-Z0-9]{13}$/)
    .default(''),
  CORS_ORIGINS: Joi.string().required(),
  WEB_APP_URL: Joi.string().uri().required(),
  // The admin panel / Seller Hub. Sellers and staff get links to it in emails.
  ADMIN_APP_URL: Joi.string().uri().default('http://localhost:5173'),
  TLS_CERT_PATH: Joi.string().allow('').default(''),
  TLS_KEY_PATH: Joi.string().allow('').default(''),

  DATABASE_URL: Joi.string()
    .uri({ scheme: ['postgres', 'postgresql'] })
    .required(),
  DATABASE_SSL: Joi.boolean().default(false),
  DATABASE_SSL_REJECT_UNAUTHORIZED: Joi.boolean().default(true),
  /** CA certificate of a managed Postgres (e.g. Aiven ca.pem). Enables verified TLS (no man-in-the-middle). */
  DATABASE_SSL_CA_PATH: Joi.string().allow('').default(''),
  DATABASE_SYNCHRONIZE: Joi.boolean()
    .default(false)
    .when('NODE_ENV', { is: isProd, then: Joi.valid(false) }),
  DATABASE_LOGGING: Joi.boolean().default(false),
  NEON_API_DNS_FALLBACK: Joi.boolean().default(false),
  DATABASE_POOL_MAX: Joi.number().integer().min(2).max(200).default(5),
  /** Optional. Shared rate limits + cache across instances. Use rediss:// in production. */
  REDIS_URL: Joi.string()
    .uri({ scheme: ['redis', 'rediss'] })
    .allow('')
    .default(''),
  LOG_LEVEL: Joi.string().valid('fatal', 'error', 'warn', 'info', 'debug', 'trace').default('info'),

  JWT_ACCESS_SECRET: secret.required(),
  JWT_ACCESS_TTL_SECONDS: Joi.number().integer().min(60).max(3600).default(900),
  JWT_ISSUER: Joi.string().default('mogo-api'),
  JWT_AUDIENCE: Joi.string().default('mogo-web'),
  REFRESH_TOKEN_TTL_DAYS: Joi.number().integer().min(1).max(90).default(14),
  CSRF_SECRET: secret.required(),
  DATA_ENCRYPTION_KEY: Joi.string()
    .base64()
    .required()
    .custom((value: string, helpers) =>
      Buffer.from(value, 'base64').length === 32
        ? value
        : helpers.message({ custom: 'DATA_ENCRYPTION_KEY must be 32 bytes, base64 encoded' }),
    ),
  LOGIN_MAX_ATTEMPTS: Joi.number().integer().min(3).max(20).default(5),
  LOGIN_LOCK_MINUTES: Joi.number().integer().min(1).max(1440).default(15),
  /** 2FA must be enabled before using finance/payout endpoints, vendor bank changes and payout requests. */
  MFA_REQUIRED_FOR_MONEY: Joi.boolean().default(true),

  COOKIE_SECURE: Joi.boolean()
    .default(true)
    .when('NODE_ENV', { is: isProd, then: Joi.valid(true) }),
  COOKIE_SAMESITE: Joi.string().valid('strict', 'lax', 'none').default('lax'),
  COOKIE_DOMAIN: Joi.string().hostname().allow('').default(''),

  TRUST_CLOUDFLARE: Joi.boolean().default(true),
  CLOUDFLARE_ONLY: Joi.boolean().default(false),
  TURNSTILE_SECRET_KEY: Joi.string().allow('').default(''),
  R2_ACCOUNT_ID: Joi.string().allow('').default(''),
  R2_ACCESS_KEY_ID: Joi.string().allow('').default(''),
  R2_SECRET_ACCESS_KEY: Joi.string().allow('').default(''),
  R2_BUCKET: Joi.string().allow('').default(''),
  R2_PUBLIC_URL: Joi.string().uri().allow('').default(''),
  UPLOAD_MAX_BYTES: Joi.number()
    .integer()
    .min(1024)
    .max(20 * 1024 * 1024)
    .default(5 * 1024 * 1024),
  UPLOAD_PRESIGN_TTL_SECONDS: Joi.number().integer().min(60).max(3600).default(300),

  /** Resend (https://resend.com) API key. Empty in development = emails are logged instead of sent. */
  RESEND_API_KEY: Joi.string()
    .pattern(/^re_[A-Za-z0-9_]+$/)
    .allow('')
    .default('')
    .when('NODE_ENV', { is: isProd, then: Joi.string().required() }),
  RESEND_API_URL: Joi.string().uri().default('https://api.resend.com'),
  /** Signing secret of the Resend webhook (whsec_...): bounces/complaints go to the suppression list. */
  RESEND_WEBHOOK_SECRET: Joi.string().allow('').default(''),
  /** Must be on a domain verified in Resend. */
  MAIL_FROM_ADDRESS: Joi.string()
    .email()
    .allow('')
    .default('')
    .when('NODE_ENV', { is: isProd, then: Joi.string().email().required() }),
  MAIL_FROM_NAME: Joi.string().default('Mogo Marketplace'),
  MAIL_REPLY_TO: Joi.string().email().allow('').default(''),
  ADMIN_ALERT_EMAILS: Joi.string().allow('').default(''),

  RAZORPAY_KEY_ID: Joi.string().allow('').default(''),
  // Razorpay Route: pay sellers through linked accounts (held until delivery + return window).
  // Needs Route activated on your Razorpay account. Off = sellers are paid through payouts as before.
  ROUTE_ENABLED: Joi.boolean().default(false),
  RAZORPAY_KEY_SECRET: Joi.string().allow('').default(''),
  RAZORPAY_WEBHOOK_SECRET: Joi.string().allow('').default(''),
  /** RazorpayX current-account number. Set to send vendor payouts automatically; empty = manual payouts. */
  RAZORPAYX_ACCOUNT_NUMBER: Joi.string().allow('').default(''),
  RAZORPAYX_WEBHOOK_SECRET: Joi.string().allow('').default(''),
  PAYOUT_MIN_AMOUNT: Joi.number().integer().min(100).default(10_000),

  /** manual = vendor types carrier + AWB; shiprocket = automatic AWB, label, pickup and tracking. */
  COURIER_PROVIDER: Joi.string().valid('manual', 'shiprocket').default('manual'),
  SHIPROCKET_BASE_URL: Joi.string().uri().default('https://apiv2.shiprocket.in/v1/external'),
  SHIPROCKET_EMAIL: Joi.string().allow('').default(''),
  SHIPROCKET_PASSWORD: Joi.string().allow('').default(''),
  /** Token you set in Shiprocket > Settings > Webhooks; sent back in the x-api-key header. */
  SHIPROCKET_WEBHOOK_TOKEN: Joi.string().allow('').default(''),
  DEFAULT_PACKAGE_WEIGHT_GRAMS: Joi.number().integer().min(1).default(500),

  CURRENCY: Joi.string().length(3).uppercase().default('INR'),
  PRICES_INCLUDE_TAX: Joi.boolean().default(true),
  SHIPPING_FLAT_FEE: Joi.number().integer().min(0).default(0),
  FREE_SHIPPING_THRESHOLD: Joi.number().integer().min(0).default(0),
  DEFAULT_COMMISSION_RATE: Joi.number().min(0).max(100).default(10),
  PRODUCT_REQUIRES_APPROVAL: Joi.boolean().default(true),
  PAYMENT_TIMEOUT_MINUTES: Joi.number().integer().min(5).max(1440).default(30),
  PAYOUT_HOLD_DAYS: Joi.number().integer().min(0).max(90).default(7),
  // Packages not shipped this many hours after the order are marked late (seller performance).
  DISPATCH_SLA_HOURS: Joi.number().integer().min(1).max(720).default(48),
  // Orders a seller hasn't accepted after this many hours are escalated to staff.
  ORDER_ACCEPT_SLA_HOURS: Joi.number().integer().min(1).max(168).default(24),
  // Payouts of at least this many paise need a second finance person to approve (maker-checker).
  PAYOUT_APPROVAL_THRESHOLD: Joi.number().integer().min(0).default(5_000_000),
  // Days after delivery a customer may ask to return an item, when its category sets none. 0 = not returnable.
  RETURN_WINDOW_DAYS: Joi.number().integer().min(0).max(90).default(7),
  // A return the seller has not answered within this many hours is approved automatically. 0 = never.
  // Marketplace tax withholding from seller earnings (India). Confirm current rates with your CA.
  TAX_WITHHOLDING_ENABLED: Joi.boolean().default(true),
  TCS_RATE_PERCENT: Joi.number().min(0).max(5).default(0.5),
  TDS_RATE_PERCENT: Joi.number().min(0).max(5).default(0.1),
  // AI helpers (listing writer, review summaries). Leave empty to switch them off.
  ANTHROPIC_API_KEY: Joi.string().allow('').default(''),
  AI_MODEL: Joi.string().default('claude-opus-5-5'),
  // Loyalty: points earned as % of delivered order value; 1 point = LOYALTY_POINT_VALUE paise.
  LOYALTY_ENABLED: Joi.boolean().default(true),
  LOYALTY_EARN_PERCENT: Joi.number().min(0).max(20).default(1),
  LOYALTY_POINT_VALUE: Joi.number().integer().min(1).default(100),
  LOYALTY_MAX_REDEEM_PERCENT: Joi.number().min(0).max(100).default(20),
  REFERRAL_REWARD_POINTS: Joi.number().integer().min(0).default(100),
  // Order updates by SMS or WhatsApp through Twilio. 'off' disables. India SMS needs DLT-registered templates;
  // WhatsApp needs an approved sender (and approved templates for messages outside a 24-hour chat window).
  MESSAGING_CHANNEL: Joi.string().valid('off', 'sms', 'whatsapp').default('off'),
  TWILIO_ACCOUNT_SID: Joi.string().allow('').default(''),
  TWILIO_AUTH_TOKEN: Joi.string().allow('').default(''),
  TWILIO_FROM: Joi.string().allow('').default(''),
  // Browser push notifications (Web Push, VAPID). Generate once with: npx web-push generate-vapid-keys
  // Empty = push off. The public key is safe to expose; keep the private key secret.
  VAPID_PUBLIC_KEY: Joi.string().allow('').default(''),
  VAPID_PRIVATE_KEY: Joi.string().allow('').default(''),
  VAPID_SUBJECT: Joi.string().allow('').default(''),
  RETURN_AUTO_APPROVE_HOURS: Joi.number().integer().min(0).max(720).default(72),

  SWAGGER_ENABLED: Joi.boolean().default(false),
}).unknown(true);

const list = (value: string): string[] =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

export function configuration() {
  const { value: env, error } = envSchema.validate(process.env, {
    abortEarly: false,
    convert: true,
  });
  if (error) {
    throw new Error(`Invalid environment configuration:\n- ${error.details.map((d) => d.message).join('\n- ')}`);
  }

  return {
    env: env.NODE_ENV as 'development' | 'production' | 'test',
    isProduction: env.NODE_ENV === 'production',
    port: env.PORT as number,
    apiPrefix: env.API_PREFIX as string,
    appName: env.APP_NAME as string,
    legalName: env.LEGAL_NAME as string,
    messaging: {
      channel: env.MESSAGING_CHANNEL as 'off' | 'sms' | 'whatsapp',
      twilioSid: env.TWILIO_ACCOUNT_SID as string,
      twilioToken: env.TWILIO_AUTH_TOKEN as string,
      from: env.TWILIO_FROM as string,
    },
    push: {
      publicKey: env.VAPID_PUBLIC_KEY as string,
      privateKey: env.VAPID_PRIVATE_KEY as string,
      subject: (env.VAPID_SUBJECT as string) || `mailto:${env.MAIL_FROM_ADDRESS as string}`,
    },
    ai: { apiKey: env.ANTHROPIC_API_KEY as string, model: env.AI_MODEL as string },
    platformGstin: env.PLATFORM_GSTIN as string,
    corsOrigins: list(env.CORS_ORIGINS),
    webAppUrl: (env.WEB_APP_URL as string).replace(/\/+$/, ''),
    adminAppUrl: (env.ADMIN_APP_URL as string).replace(/\/+$/, ''),
    swaggerEnabled: env.SWAGGER_ENABLED as boolean,
    tls: {
      certPath: env.TLS_CERT_PATH as string,
      keyPath: env.TLS_KEY_PATH as string,
    },
    postgres: {
      url: env.DATABASE_URL as string,
      ssl: env.DATABASE_SSL as boolean,
      sslRejectUnauthorized: env.DATABASE_SSL_REJECT_UNAUTHORIZED as boolean,
      sslCaPath: env.DATABASE_SSL_CA_PATH as string,
      synchronize: env.DATABASE_SYNCHRONIZE as boolean,
      logging: env.DATABASE_LOGGING as boolean,
      poolMax: env.DATABASE_POOL_MAX as number,
    },
    neonDnsFallback: env.NEON_API_DNS_FALLBACK as boolean,
    redisUrl: env.REDIS_URL as string,
    logLevel: env.LOG_LEVEL as string,
    auth: {
      accessSecret: env.JWT_ACCESS_SECRET as string,
      accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS as number,
      issuer: env.JWT_ISSUER as string,
      audience: env.JWT_AUDIENCE as string,
      refreshTtlDays: env.REFRESH_TOKEN_TTL_DAYS as number,
      csrfSecret: env.CSRF_SECRET as string,
      loginMaxAttempts: env.LOGIN_MAX_ATTEMPTS as number,
      loginLockMinutes: env.LOGIN_LOCK_MINUTES as number,
      mfaRequiredForMoney: env.MFA_REQUIRED_FOR_MONEY as boolean,
    },
    encryptionKey: Buffer.from(env.DATA_ENCRYPTION_KEY as string, 'base64'),
    cookie: {
      secure: env.COOKIE_SECURE as boolean,
      sameSite: env.COOKIE_SAMESITE as 'strict' | 'lax' | 'none',
      domain: (env.COOKIE_DOMAIN as string) || undefined,
    },
    cloudflare: {
      trustProxy: env.TRUST_CLOUDFLARE as boolean,
      onlyAllowCloudflare: env.CLOUDFLARE_ONLY as boolean,
      turnstileSecret: env.TURNSTILE_SECRET_KEY as string,
      r2: {
        accountId: env.R2_ACCOUNT_ID as string,
        accessKeyId: env.R2_ACCESS_KEY_ID as string,
        secretAccessKey: env.R2_SECRET_ACCESS_KEY as string,
        bucket: env.R2_BUCKET as string,
        publicUrl: (env.R2_PUBLIC_URL as string).replace(/\/+$/, ''),
      },
    },
    uploadMaxBytes: env.UPLOAD_MAX_BYTES as number,
    uploadPresignTtlSeconds: env.UPLOAD_PRESIGN_TTL_SECONDS as number,
    mail: {
      resendApiKey: env.RESEND_API_KEY as string,
      resendApiUrl: (env.RESEND_API_URL as string).replace(/\/+$/, ''),
      resendWebhookSecret: env.RESEND_WEBHOOK_SECRET as string,
      fromAddress: env.MAIL_FROM_ADDRESS as string,
      fromName: env.MAIL_FROM_NAME as string,
      replyTo: env.MAIL_REPLY_TO as string,
      adminAlertEmails: list(env.ADMIN_ALERT_EMAILS),
    },
    razorpay: {
      keyId: env.RAZORPAY_KEY_ID as string,
      keySecret: env.RAZORPAY_KEY_SECRET as string,
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET as string,
      xAccountNumber: env.RAZORPAYX_ACCOUNT_NUMBER as string,
      xWebhookSecret: env.RAZORPAYX_WEBHOOK_SECRET as string,
      routeEnabled: env.ROUTE_ENABLED as boolean,
    },
    courier: {
      provider: env.COURIER_PROVIDER as 'manual' | 'shiprocket',
      shiprocket: {
        baseUrl: (env.SHIPROCKET_BASE_URL as string).replace(/\/+$/, ''),
        email: env.SHIPROCKET_EMAIL as string,
        password: env.SHIPROCKET_PASSWORD as string,
        webhookToken: env.SHIPROCKET_WEBHOOK_TOKEN as string,
      },
      defaultWeightGrams: env.DEFAULT_PACKAGE_WEIGHT_GRAMS as number,
    },
    commerce: {
      currency: env.CURRENCY as string,
      pricesIncludeTax: env.PRICES_INCLUDE_TAX as boolean,
      shippingFlatFee: env.SHIPPING_FLAT_FEE as number,
      freeShippingThreshold: env.FREE_SHIPPING_THRESHOLD as number,
      defaultCommissionRate: env.DEFAULT_COMMISSION_RATE as number,
      productRequiresApproval: env.PRODUCT_REQUIRES_APPROVAL as boolean,
      paymentTimeoutMinutes: env.PAYMENT_TIMEOUT_MINUTES as number,
      payoutHoldDays: env.PAYOUT_HOLD_DAYS as number,
      payoutApprovalThreshold: env.PAYOUT_APPROVAL_THRESHOLD as number,
      dispatchSlaHours: env.DISPATCH_SLA_HOURS as number,
      orderAcceptSlaHours: env.ORDER_ACCEPT_SLA_HOURS as number,
      returnWindowDays: env.RETURN_WINDOW_DAYS as number,
      returnAutoApproveHours: env.RETURN_AUTO_APPROVE_HOURS as number,
      loyalty: {
        enabled: env.LOYALTY_ENABLED as boolean,
        earnPercent: env.LOYALTY_EARN_PERCENT as number,
        pointValue: env.LOYALTY_POINT_VALUE as number,
        maxRedeemPercent: env.LOYALTY_MAX_REDEEM_PERCENT as number,
        referralPoints: env.REFERRAL_REWARD_POINTS as number,
      },
      taxWithholding: {
        enabled: env.TAX_WITHHOLDING_ENABLED as boolean,
        tcsPercent: env.TCS_RATE_PERCENT as number,
        tdsPercent: env.TDS_RATE_PERCENT as number,
      },
      payoutMinAmount: env.PAYOUT_MIN_AMOUNT as number,
    },
  };
}

export type AppConfig = ReturnType<typeof configuration>;

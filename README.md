# Mogo Marketplace API

Multi-vendor e-commerce backend: **NestJS 12 + TypeScript (ESM)** on a single **PostgreSQL** database (TypeORM), designed to run behind **Cloudflare**.

## Data model (PostgreSQL)

| Area | Tables |
| --- | --- |
| Identity | `users`, `sessions`, `user_tokens`, `addresses` |
| Marketplace | `vendors` (bank/PAN encrypted), `categories`, `products`, `product_variants` (stock, `CHECK stock >= 0`), `reviews` |
| Shopping | `cart_items`, `wishlist_items`, `browsing_history` (purged after 90 days), `coupons`, `coupon_redemptions` |
| Orders & money | `orders` → `vendor_orders` → `order_items`, `order_status_history`, `payments`, `vendor_ledger_entries`, `payouts` |
| Shipping | `shipments` (one per vendor order), `shipment_events` (tracking scans) |
| Content & ops | `blogs`, `blog_comments`, `banners`, `enquiries`, `uploads`, `webhook_events`, `audit_logs` (purged after 1 year) |

One database means checkout is a single transaction: stock reservation, order, coupon use and clearing the cart commit together or not at all.
Product search uses PostgreSQL full-text search (a generated, GIN-indexed `tsvector` over name, brand and short description) with prefix matching, so typing `mang` finds "Mango Pickle".
Variant attributes (size, weight, colour, …) are stored as JSONB.

**Money is always an integer in minor units** (paise: `15000` = ₹150.00), the same as Razorpay. Prices are read from the catalog on the server at checkout. The client never sends an amount.

## Multi-vendor model

- A customer applies with `POST /vendors/apply` (email must be verified). An admin approves the application, which makes the user a `vendor`.
- Vendors manage only their own products, orders, coupons, reviews and payouts. Every `/vendor/*` query is scoped by the caller's store (`ApprovedVendorGuard`).
- Products go through moderation (`PRODUCT_REQUIRES_APPROVAL`). Editing a live product's content sends it back to review; changes to price or stock do not.
- One checkout creates one **order**, split into one **vendor order** per seller. Each vendor order has its own status, tracking, commission, refund and payout.
- Commission is a per-vendor percentage, snapshotted on each order. Platform coupons are funded by the platform; vendor coupons are funded by the vendor.

Vendor-order status flow:
`awaiting_payment → pending → confirmed → processing → shipped → out_for_delivery → delivered (→ returned)`.
Customers may cancel while `pending`/`confirmed`. Cancelling releases stock, refunds online payments and cancels the courier booking automatically.

## Money management

Every rupee owed to a seller is an entry in the append-only **vendor ledger** (`vendor_ledger_entries`). A balance is simply the sum of entries; rows are never edited.

| Entry | When | Amount |
| --- | --- | --- |
| `sale` | vendor order delivered | + vendor earning, withdrawable after `PAYOUT_HOLD_DAYS` (return window) |
| `return` | returned after delivery | − the same earning |
| `payout` | payout created | − payout amount |
| `payout_reversal` | payout failed / reversed / cancelled | + payout amount |
| `adjustment` | finance staff (reason required, audited) | ± any amount |

- Every posting locks the vendor row first, and automatic postings are unique per order/payout, so concurrent requests and webhook retries can never double-credit or overdraw.
- **Payouts:** a vendor requests `POST /vendor/payouts` (whole available balance or part), or finance creates one. Without RazorpayX they wait as `pending` until finance transfers the money and marks them paid with the bank UTR. With `RAZORPAYX_ACCOUNT_NUMBER` set they are sent automatically by IMPS/NEFT (idempotency key = payout id, stuck sends retried every 10 minutes, status from RazorpayX webhooks; failures credit the balance back).
- **Anti-fraud:** payouts are paused for 48 hours after the bank account changes, the store owner is emailed on every bank change, only one payout can be in progress per store, and payout/bank/finance endpoints require 2FA.
- **Platform view:** `GET /admin/finance/summary?from=&to=` gives GMV, COD GMV, online collections, refunds, commission, platform-funded discounts, net revenue, payouts and what is owed to vendors right now.

## Shipping (courier)

`COURIER_PROVIDER=manual`: sellers enter carrier + AWB when marking an order shipped.

`COURIER_PROVIDER=shiprocket` (Shiprocket aggregates Delhivery, Blue Dart, Xpressbees, Ekart, DTDC and others):

1. Seller confirms the order, then `POST /vendor/orders/:id/shipment` (optionally weight/box size; otherwise taken from variant `weightGrams`/dimensions). The API registers the seller's pickup address the first time, creates the Shiprocket order, assigns an AWB, generates the label and schedules pickup. Each step is saved, so a retry resumes instead of double-booking.
2. Shiprocket's tracking webhook moves the order automatically: picked up → `shipped`, out for delivery, `delivered` (credits the vendor ledger), RTO delivered → `returned`. Scans are stored for the customer timeline (`GET /orders/:id/tracking`).
3. At checkout every seller's pincode-to-pincode route (and COD availability) is checked; results are cached for 6 hours and the check fails open if the courier API is down. Product pages can call `GET /shipping/serviceability?vendorId=&pincode=&cod=`.

## Email (Resend)

Transactional email (verification, password reset, order updates, vendor notices) goes through the [Resend](https://resend.com) HTTP API.

- Sends are queued and retried on Resend's rate limit (429) and server errors; order emails carry an idempotency key, so a retry never sends a duplicate.
- A mail problem is logged and never fails the API request that triggered it. Without `RESEND_API_KEY` (development) emails are only logged.
- The Resend webhook (Svix-signed, 5-minute replay window) puts hard bounces and spam complaints on a **suppression list**; those addresses are skipped from then on. Staff can view or remove entries at `admin/email-suppressions`.
- Setup: verify your sending domain in Resend (SPF + DKIM; add a DMARC record too), set `RESEND_API_KEY` and `MAIL_FROM_ADDRESS` on that domain, and add the webhook (events `email.bounced`, `email.complained`) with its secret in `RESEND_WEBHOOK_SECRET`.

## Image uploads (Cloudflare R2, presigned)

1. `POST /uploads/presign { folder, contentType, size }` → `{ uploadId, uploadUrl, headers }`. The URL is valid for `UPLOAD_PRESIGN_TTL_SECONDS` and its signature covers the exact content type and size.
2. Browser: `PUT uploadUrl` with the file body and the returned `Content-Type` header (straight to R2, no load on the API).
3. `POST /uploads/:uploadId/confirm` → the server checks size and magic bytes, publishes the file and returns its CDN `url`. Only confirmed URLs are accepted on products, avatars, banners, etc.; anything under `tmp/` is rejected and abandoned uploads are deleted hourly.

`POST /uploads/images/:folder` (multipart through the API) still works for small images.

## Getting started

```bash
cp .env.example .env               # fill in secrets (generation commands are in the file)
docker compose up -d               # local Postgres 18 + Redis (or point DATABASE_URL/REDIS_URL at your own)
bun install --frozen-lockfile
bun run migration:run              # create the schema
SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='a-long-unique-password' bun run seed:admin
bun run start:dev                  # http://localhost:4000/api/v1 , Swagger at /api/v1/docs
```

The seed command creates a verified super admin only if there is no existing super admin and the email is unused. Rerunning it leaves existing accounts unchanged.

If your local DNS resolver cannot resolve a public Neon hostname, set `NEON_API_DNS_FALLBACK=true` in your local `.env` for the server and `NEON_CLI_DNS_FALLBACK=true` for seed and migration commands. New database connections then try Google Public DNS after a failed system lookup. Only the hostname is sent to the resolver. The fallback requires `sslmode=verify-full`, accepts optional `channel_binding`, and verifies TLS against the original hostname. Both options default to false. Restart the API after editing the settings.

Use Node.js 22.13 or later in the 22.x series and Bun 1.3.14. With nvm, run `nvm use` in the repository to select the tested Node.js version. Vercel uses Node.js 22.x. Its build bundles Throttler and sanitize-html as ES modules in the deployment's installed dependencies, then checks that the app imports with Node's synchronous `require(ESM)` support disabled. Run the Vercel build in a disposable checkout because it replaces installed package entry points.

Run `bun run check` for type checking, linting, unit tests and a production build.

Run `bun run test:http` for Supertest checks of the dashboard, JSON health endpoints, outage handling and recovery. These tests use a simulated database and start a temporary HTTP listener.

For integration tests, use a separate test environment with disposable PostgreSQL and Redis instances. Set `DATABASE_URL` and `REDIS_URL` there, run `bun run migration:run`, then `bun run test:e2e`. The suite writes test records, uses a fake Razorpay service and generates temporary push keys. It rebuilds the app first because Nest needs compiled decorator metadata.

After changing an entity, run `bun run migration:generate`, review the generated file in `src/database/migrations/`, then commit it.

`DATABASE_POOL_MAX` applies per API process and defaults to 5. With `VERCEL=1`, the API caps each pool at 2 and expires idle connections after 5 seconds. Other processes use a 30-second idle timeout. All pools can shrink to zero.

If PostgreSQL runs out of ordinary connection slots (SQLSTATE `53300`) during startup, the API keeps serving liveness, returns HTTP 503 for readiness and API calls, and shows the retry page at `/`. Incoming requests share a single reconnect attempt after a 5-second cooldown. When ready, `GET /` displays a public server status page that refreshes every minute. Clients requesting `Accept: application/json` receive `{"status":"ok"}`. The root never redirects to `WEB_APP_URL`. Set that variable to the public storefront URL in production for customer links in emails and messages.

On a small managed plan, use the provider’s pooled PostgreSQL URL for the API if available. Budget for all active instances, other clients and maintenance. Run migrations separately using a direct database connection.

## Security

| Area | What is in place |
| --- | --- |
| Sessions | Access JWT (15 min) and refresh token, both in **httpOnly, Secure, SameSite** cookies (`__Host-`/`__Secure-` prefixes). Nothing is stored where JavaScript can read it. |
| Refresh | Rotated on every use. Replaying an old token revokes the session (theft detection). Logout, password change and suspension take effect immediately because each request checks the session in the DB. |
| CSRF | Signed double-submit token (`GET /auth/csrf` → `X-CSRF-Token` header) plus an Origin allow-list on every state-changing request. |
| Passwords | argon2id (OWASP parameters), upgraded on login if the parameters change. Generic login errors, constant-time handling of unknown emails, lockout after `LOGIN_MAX_ATTEMPTS`. |
| Two-factor (2FA) | TOTP authenticator apps (Google Authenticator, Authy, Microsoft Authenticator). Secret encrypted at rest, codes single-use (replay-proof), 10 hashed single-use recovery codes, failed codes count towards lockout. Required for finance, payouts, payout-detail reveal and bank changes (`MFA_REQUIRED_FOR_MONEY`). |
| Authorisation | Global auth guard (routes are private unless marked `@Public`), role guard (`customer`, `vendor`, `support`, `admin`, `super_admin`), and ownership checks on every lookup (no IDOR). |
| Input | Global `ValidationPipe` with whitelist + forbid unknown fields (no mass assignment), UUID param pipes, parameterised SQL everywhere, escaped `LIKE` input, sanitised full-text queries, sanitised blog HTML, magic-byte image checks. |
| Payments | Server-computed totals, Razorpay signature **and** amount verified against the gateway, raw-body HMAC webhooks processed exactly once (event-id store), idempotent capture, expiry of unpaid orders with reconciliation for missed webhooks, automatic refunds with refund-status webhooks. |
| Webhooks | Razorpay / RazorpayX: HMAC over the raw body. Resend: Svix signature with replay window. Shiprocket: shared token in `x-api-key`. All compared in constant time; all handlers idempotent. |
| Uploads | Presigned R2 URLs sign content type + size, files are quarantined under `tmp/` until the server verifies magic bytes, SVG refused, per-role folders, per-user pending limit. |
| Data at rest | Vendor bank details and PAN encrypted with AES-256-GCM (`DATA_ENCRYPTION_KEY`). Reading them is admin-only and audited. |
| Transport / headers | Helmet (HSTS preload, strict CSP, no-referrer), strict CORS allow-list with credentials, request size limits, `x-powered-by` off. |
| Abuse | Per-IP rate limits (stricter on auth, checkout, uploads, payouts), shared across instances through Redis; Cloudflare Turnstile on register/login/forgot-password/contact; slow-client timeouts. |
| Monitoring | Structured JSON logs (pino) with cookies, CSRF tokens, signatures and API keys redacted; audit log of logins, 2FA, lockouts, admin and finance actions, payments, payouts and order changes. Errors return a `requestId` (the Cloudflare Ray ID when present) and never leak internals. |

## Performance

- **Edge caching:** public catalog/content GETs send `Cache-Control: public, s-maxage=…, stale-while-revalidate` so Cloudflare serves them from its edge; everything else is `no-store`.
- **Redis (optional):** shared rate limits and a read-through cache (category tree, courier serviceability, Shiprocket token). Without `REDIS_URL` both fall back to memory. The in-process data cache keeps up to 5,000 entries and evicts the least recently used first. Concurrent callers on the same instance share one lookup and computation per key, including when Redis is enabled.
- **Database:** single-transaction checkout, GIN full-text index, composite indexes on every listing path, partial index for the active storefront, configurable pool (`DATABASE_POOL_MAX`), 15 s statement timeout.
- **Horizontal scaling:** the API is stateless (sessions in Postgres, counters in Redis); run several containers behind Cloudflare. Cron jobs are safe on every instance because all state changes are conditional.

## Cloudflare setup checklist

1. **DNS:** proxy (orange cloud) `api.example.com` to the server.
2. **SSL/TLS:** mode **Full (strict)**. Create an **Origin Certificate** and set `TLS_CERT_PATH`/`TLS_KEY_PATH`, or run behind **Cloudflare Tunnel**. Enable "Always Use HTTPS" and HSTS.
3. **Origin lock-down:** firewall the server so only [Cloudflare IPs](https://www.cloudflare.com/ips/) reach it, or set `CLOUDFLARE_ONLY=true` as a backstop. `TRUST_CLOUDFLARE=true` makes `req.ip` the real visitor IP for rate limits and audit.
4. **WAF:** enable the managed rules. Add rate-limiting rules for `/api/v1/auth/*` and `/api/v1/checkout`.
5. **Turnstile:** create a widget and set `TURNSTILE_SECRET_KEY`. The frontend sends the token in the `cf-turnstile-response` header.
6. **R2:** create a bucket, bind a custom domain (for example `cdn.example.com`), create an API token (Object Read & Write, that bucket only), and fill the `R2_*` variables. Then:
   - **CORS** (bucket > Settings > CORS policy), so browsers can PUT presigned uploads:

     ```json
     [{ "AllowedOrigins": ["https://shop.example.com", "https://seller.example.com"], "AllowedMethods": ["PUT"], "AllowedHeaders": ["Content-Type"], "MaxAgeSeconds": 3600 }]
     ```

   - **Lifecycle rule:** delete objects with prefix `tmp/` after 1 day (backstop for the hourly cleanup job).
   - **Response header** on the CDN hostname (Rules > Transform Rules): `X-Content-Type-Options: nosniff`.
7. **Caching:** add a Cache Rule "Eligible for cache" for `api.example.com/api/v1/*` with "Respect origin Cache-Control". The API only marks public catalog/content GETs as cacheable; everything else is `no-store`.
8. **Webhooks:** allow these paths through the WAF/bot rules without challenges: `/api/v1/payments/razorpay/webhook`, `/api/v1/payouts/razorpayx/webhook`, `/api/v1/shipping/shiprocket/webhook`, `/api/v1/mail/resend/webhook`.

## Frontend integration

For first-deployment administration, the API includes an admin console at
`/api/v1/dashboard`. It signs in with the existing cookie/CSRF flow and includes
the platform overview plus searchable user, vendor, product and order views.
Admins can also approve pending vendors and products. A separate storefront or
full custom admin frontend can continue to use the API as shown below.

```ts
// Always send cookies; never store tokens yourself.
const api = (path: string, init: RequestInit = {}) =>
  fetch(`https://api.example.com/api/v1${path}`, { credentials: 'include', ...init });

const { csrfToken } = await (await api('/auth/csrf')).json(); // once per page load and after login/logout

await api('/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken, 'cf-turnstile-response': turnstileToken },
  body: JSON.stringify({ email, password }),
});
// On 401: POST /auth/refresh once (with X-CSRF-Token), then retry; if that fails, send the user to login.
// If login returns { mfaRequired: true, mfaToken }, ask for the 6-digit code and POST /auth/login/mfa { mfaToken, code }.
```

2FA setup screen: `POST /auth/mfa/setup` → show `otpauthUrl` as a QR code → `POST /auth/mfa/enable { code }` → show the returned recovery codes once and ask the user to save them.

Cart: products come with `variants[]`. Add one with `POST /cart/items { variantId, quantity }`.

Razorpay: `POST /checkout` with `paymentMethod: "razorpay"` returns `payment.{keyId, razorpayOrderId, amount, currency}`. Open Razorpay Checkout with those values. On success, send the three ids it returns to `POST /payments/razorpay/verify`.

## Route overview (prefix `/api/v1`)

| Area | Routes |
| --- | --- |
| Auth | `GET auth/csrf`, `POST auth/register · login · login/mfa · refresh · logout · logout-all · change-password · forgot-password · reset-password · verify-email · resend-verification`, `POST auth/mfa/setup · enable · disable`, `GET auth/me · sessions` |
| Profile | `GET/PATCH users/me`, `POST users/me/delete`, `CRUD addresses` |
| Storefront | `GET categories`, `GET products` (search, filters, sort, pagination), `GET products/:idOrSlug`, `GET stores/:slug`, `GET banners`, `GET blogs`, `GET shipping/serviceability`, `GET geo` |
| Shopping | `cart` + `cart/items`, `wishlist`, `history`, `POST checkout/preview`, `POST checkout`, `orders` (+ `/:id/cancel`, `/:id/tracking`), `payments/razorpay/verify`, `payments/orders/:id/retry`, reviews under `products/:id/reviews` |
| Uploads | `POST uploads/presign`, `POST uploads/:id/confirm`, `POST uploads/images/:folder` |
| Vendor | `POST vendors/apply`, `GET vendors/me`, `PATCH vendor/store`, `PUT vendor/store/bank-account` (2FA), `vendor/products`, `vendor/orders` (+ `/:id/shipment`), `vendor/coupons`, `vendor/reviews`, `vendor/dashboard`, `GET vendor/balance · ledger`, `GET/POST vendor/payouts` (request: 2FA) |
| Admin | `admin/dashboard`, `admin/users` (+ staff, status, role), `admin/vendors` (approve, reject, suspend, commission, payout-details: 2FA), `admin/categories`, `admin/products` (approve, reject, flags), `admin/orders`, `admin/vendor-orders/:id/status · refund`, `admin/coupons`, `admin/reviews`, `admin/blogs`, `admin/blog-comments`, `admin/banners`, `admin/enquiries`, `admin/email-suppressions` |
| Finance (admin, 2FA) | `GET admin/finance/summary · ledger · vendors/:id/balance · payouts`, `POST admin/finance/payouts · adjustments`, `PATCH admin/finance/payouts/:id/paid`, `POST admin/finance/payouts/:id/cancel` |
| Ops | `GET health/live · ready`; webhooks `POST payments/razorpay/webhook`, `POST payouts/razorpayx/webhook`, `POST shipping/shiprocket/webhook`, `POST mail/resend/webhook` |

Full request and response schemas are in Swagger (`SWAGGER_ENABLED=true`, on by default only in `.env.example`).

## Production notes

- `NODE_ENV=production` refuses to start with `COOKIE_SECURE=false` or `DATABASE_SYNCHRONIZE=true`.
- Set `REDIS_URL` as soon as you run more than one instance, otherwise each instance keeps its own rate-limit counters.
- Cron jobs (unpaid-order expiry, payout retries, upload and log cleanup) run on every instance. That is safe because all state changes are conditional.
- Back up `DATA_ENCRYPTION_KEY` securely. Without it, encrypted vendor bank details, PAN and 2FA secrets cannot be recovered.
- Enable 2FA on every staff account before go-live; finance endpoints refuse staff without it.
- Before enabling RazorpayX or Shiprocket in production, run one real low-value payout and one real shipment end to end in their test/sandbox modes. These integrations are built to the providers' documented APIs but were not exercised against live accounts here.

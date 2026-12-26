/**
 * Razorpay Route end-to-end, against a real Postgres + Redis (set DATABASE_URL / REDIS_URL to throwaway
 * instances, migrated) with Razorpay replaced by an in-memory fake. Covers: transfers on capture,
 * hold until delivery + return window, ledger offset, item-return reversal, failed reversal → recovery
 * from the next transfer, cancellation reversal, transfer webhooks.
 *
 *   DATABASE_URL=… REDIS_URL=… bun run test:e2e
 */
import { Test } from '@nestjs/testing';
import type { INestApplicationContext } from '@nestjs/common';
import type { Request } from 'express';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { generateVAPIDKeys } from 'web-push';
import { Role, VendorStatus } from '../src/common/enums.js';
import type { AuthUser, VendorContext } from '../src/common/types.js';

// Nest needs decorator metadata, which Vitest's transform doesn't emit: run against the compiled build
// (`npx nest build` first). Types still come from src.
const dist = <T>(path: string): Promise<T> =>
  import(/* @vite-ignore */ pathToFileURL(resolve(process.cwd(), 'dist', `${path}.js`)).href) as Promise<T>;
let AppModule: typeof import('../src/app.module.js').AppModule;
let AddressesService: typeof import('../src/modules/addresses/addresses.service.js').AddressesService;
let CategoriesService: typeof import('../src/modules/catalog/categories.service.js').CategoriesService;
let ProductsService: typeof import('../src/modules/catalog/products.service.js').ProductsService;
let ProductGroupsService: typeof import('../src/modules/catalog/product-groups.js').ProductGroupsService;
let FlashSalesService: typeof import('../src/modules/catalog/flash-sales.js').FlashSalesService;
let SponsoredService: typeof import('../src/modules/catalog/sponsored.js').SponsoredService;
let AiGovernance: typeof import('../src/modules/ai/ai-governance.js').AiGovernance;
let PushService: typeof import('../src/modules/notifications/push.service.js').PushService;
let RecommendationEventsController: typeof import('../src/modules/ai/ai-admin.controller.js').RecommendationEventsController;
let isFlashSaleLock: typeof import('../src/common/filters/all-exceptions.filter.js').isFlashSaleLock;
let CheckoutService: typeof import('../src/modules/orders/checkout.service.js').CheckoutService;
let OrdersService: typeof import('../src/modules/orders/orders.service.js').OrdersService;
let ReturnsService: typeof import('../src/modules/orders/returns/returns.service.js').ReturnsService;
let Payment: typeof import('../src/modules/payments/payment.entity.js').Payment;
let PaymentsService: typeof import('../src/modules/payments/payments.service.js').PaymentsService;
let RazorpayService: typeof import('../src/modules/payments/razorpay.service.js').RazorpayService;
let RouteService: typeof import('../src/modules/payments/route.service.js').RouteService;

/** Records every Route call; `failReversals` simulates an already-settled linked account. */
class FakeRazorpay {
  enabled = true;
  failReversals = false;
  transfers: { id: string; paymentId: string; account: string; amount: number; onHold: boolean }[] = [];
  holds: { id: string; until: number }[] = [];
  reversals: { id: string; amount: number }[] = [];
  refunds: { paymentId: string; amount: number }[] = [];
  get keyId() {
    return 'rzp_test_fake';
  }
  async createOrder(amount: number) {
    return { id: `order_${randomUUID().slice(0, 12)}`, amount, currency: 'INR' };
  }
  async fetchPayment() {
    return null;
  }
  async fetchCapturedPayment() {
    return null;
  }
  verifyPaymentSignature() {
    return true;
  }
  async refund(paymentId: string, amount: number) {
    this.refunds.push({ paymentId, amount });
    return { id: `rfnd_${randomUUID().slice(0, 8)}`, status: 'processed' };
  }
  async transferFromPayment(
    paymentId: string,
    list: { account: string; amount: number; notes: Record<string, string>; onHold: boolean }[],
  ) {
    return list.map((t) => {
      const id = `trf_${randomUUID().slice(0, 12)}`;
      this.transfers.push({ id, paymentId, account: t.account, amount: t.amount, onHold: t.onHold });
      return { id, status: 'processed', settlement_status: 'on_hold', notes: t.notes, amount: t.amount };
    });
  }
  async holdTransferUntil(id: string, until: number) {
    this.holds.push({ id, until });
    return {};
  }
  async reverseTransfer(id: string, amount: number) {
    if (this.failReversals)
      throw { error: { description: 'The linked account does not have sufficient balance to process reversal.' } };
    this.reversals.push({ id, amount });
    return { id: `rvrsl_${randomUUID().slice(0, 10)}` };
  }
  async fetchTransfer(id: string) {
    const t = this.transfers.find((x) => x.id === id)!;
    return { id, status: 'processed', settlement_status: 'on_hold', amount: t.amount, amount_reversed: 0 };
  }
}

// Minimal Express request: services read headers with req.get() (e.g. the checkout Idempotency-Key).
const headers: Record<string, string> = {};
const req = {
  headers,
  ip: '127.0.0.1',
  socket: {},
  get: (name: string) => headers[name.toLowerCase()],
  header: (name: string) => headers[name.toLowerCase()],
} as unknown as Request;
const PAISE = (rupees: number) => rupees * 100;

describe('Razorpay Route', () => {
  let app: INestApplicationContext;
  let db: DataSource;
  const fake = new FakeRazorpay();
  let admin: AuthUser, customer: AuthUser, vendorUser: AuthUser, vendor: VendorContext;
  let categoryId: string, variantId: string, addressId: string;

  const sum = async (vendorId: string) =>
    Number(
      (
        (await db.query(
          `SELECT COALESCE(SUM(amount),0)::bigint AS s FROM vendor_ledger_entries WHERE "vendorId" = $1`,
          [vendorId],
        )) as { s: string }[]
      )[0]!.s,
    );
  const ledgerFor = async (voId: string) =>
    Object.fromEntries(
      (
        (await db.query(
          `SELECT type, SUM(amount)::bigint AS a FROM vendor_ledger_entries WHERE "vendorOrderId" = $1 GROUP BY type`,
          [voId],
        )) as { type: string; a: string }[]
      ).map((r) => [r.type, Number(r.a)]),
    );

  /** Customer orders `qty`, pays online; returns { orderId, voId }. */
  const placeAndPay = async (qty: number) => {
    await db.query(`DELETE FROM cart_items WHERE "userId" = $1`, [customer.id]);
    await db.query(`INSERT INTO cart_items ("userId", "variantId", quantity) VALUES ($1, $2, $3)`, [
      customer.id,
      variantId,
      qty,
    ]);
    const placed = (await app
      .get(CheckoutService)
      .checkout(customer, { addressId, paymentMethod: 'razorpay' } as never, req)) as { order: { id: string } };
    const payment = await db.getRepository(Payment).findOneByOrFail({ orderId: placed.order.id });
    await app
      .get(PaymentsService)
      .markPaid(
        payment,
        {
          id: `pay_${randomUUID().slice(0, 12)}`,
          order_id: payment.providerOrderId,
          amount: payment.amount,
          currency: payment.currency,
          status: 'captured',
        } as never,
        'test',
      );
    await app.get(RouteService).ensureTransfers(placed.order.id); // idempotent: markPaid already started it
    const [vo] = (await db.query(`SELECT id FROM vendor_orders WHERE "orderId" = $1`, [placed.order.id])) as {
      id: string;
    }[];
    return { orderId: placed.order.id, voId: vo!.id };
  };
  const deliver = async (voId: string) => {
    for (const status of ['confirmed', 'processing', 'shipped', 'delivered']) {
      await app
        .get(OrdersService)
        .adminUpdateStatus(
          admin,
          voId,
          { status, ...(status === 'shipped' ? { carrier: 'Test', trackingNumber: 'AWB1' } : {}) } as never,
          req,
        );
    }
  };
  const returnOne = async (orderId: string, voId: string) => {
    const returns = app.get(ReturnsService);
    const [item] = (await db.query(`SELECT id FROM order_items WHERE "vendorOrderId" = $1`, [voId])) as {
      id: string;
    }[];
    const rr = await returns.create(customer, orderId, {
      vendorOrderId: voId,
      items: [{ orderItemId: item!.id, quantity: 1 }],
      reason: 'size_fit',
    } as never);
    await returns.decide('vendor', rr.id, { action: 'approve' } as never, vendorUser, vendor.id);
    await returns.decide('vendor', rr.id, { action: 'receive', restock: true } as never, vendorUser, vendor.id);
    return rr.id;
  };

  beforeAll(async () => {
    const keys = generateVAPIDKeys();
    vi.stubEnv('VAPID_PUBLIC_KEY', keys.publicKey);
    vi.stubEnv('VAPID_PRIVATE_KEY', keys.privateKey);
    vi.stubEnv('ROUTE_ENABLED', 'true');
    vi.stubEnv('TAX_WITHHOLDING_ENABLED', 'true');
    ({ AppModule } = await dist<typeof import('../src/app.module.js')>('app.module'));
    ({ AddressesService } = await dist<typeof import('../src/modules/addresses/addresses.service.js')>(
      'modules/addresses/addresses.service',
    ));
    ({ CategoriesService } = await dist<typeof import('../src/modules/catalog/categories.service.js')>(
      'modules/catalog/categories.service',
    ));
    ({ ProductsService } = await dist<typeof import('../src/modules/catalog/products.service.js')>(
      'modules/catalog/products.service',
    ));
    ({ ProductGroupsService } = await dist<typeof import('../src/modules/catalog/product-groups.js')>(
      'modules/catalog/product-groups',
    ));
    ({ FlashSalesService } = await dist<typeof import('../src/modules/catalog/flash-sales.js')>(
      'modules/catalog/flash-sales',
    ));
    ({ SponsoredService } = await dist<typeof import('../src/modules/catalog/sponsored.js')>(
      'modules/catalog/sponsored',
    ));
    ({ AiGovernance } = await dist<typeof import('../src/modules/ai/ai-governance.js')>('modules/ai/ai-governance'));
    ({ PushService } = await dist<typeof import('../src/modules/notifications/push.service.js')>('modules/notifications/push.service'));
    ({ RecommendationEventsController } = await dist<typeof import('../src/modules/ai/ai-admin.controller.js')>('modules/ai/ai-admin.controller'));
    ({ isFlashSaleLock } = await dist<typeof import('../src/common/filters/all-exceptions.filter.js')>(
      'common/filters/all-exceptions.filter',
    ));
    ({ CheckoutService } = await dist<typeof import('../src/modules/orders/checkout.service.js')>(
      'modules/orders/checkout.service',
    ));
    ({ OrdersService } = await dist<typeof import('../src/modules/orders/orders.service.js')>(
      'modules/orders/orders.service',
    ));
    ({ ReturnsService } = await dist<typeof import('../src/modules/orders/returns/returns.service.js')>(
      'modules/orders/returns/returns.service',
    ));
    ({ Payment } = await dist<typeof import('../src/modules/payments/payment.entity.js')>(
      'modules/payments/payment.entity',
    ));
    ({ PaymentsService } = await dist<typeof import('../src/modules/payments/payments.service.js')>(
      'modules/payments/payments.service',
    ));
    ({ RazorpayService } = await dist<typeof import('../src/modules/payments/razorpay.service.js')>(
      'modules/payments/razorpay.service',
    ));
    ({ RouteService } = await dist<typeof import('../src/modules/payments/route.service.js')>(
      'modules/payments/route.service',
    ));
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(RazorpayService)
      .useValue(fake)
      .compile();
    app = moduleRef;
    await app.init();
    db = app.get(DataSource);

    const tag = randomUUID().slice(0, 6);
    const user = async (role: Role, email: string) => {
      const [u] = (await db.query(
        `INSERT INTO users (email, "firstName", role, "passwordHash", "passwordChangedAt", "emailVerifiedAt") VALUES ($1, 'T', $2, 'x', now(), now()) RETURNING id`,
        [email, role],
      )) as { id: string }[];
      return { id: u!.id, email, role, sessionId: 's' } as AuthUser;
    };
    admin = await user(Role.SUPER_ADMIN, `admin-${tag}@route.test`);
    customer = await user(Role.CUSTOMER, `cust-${tag}@route.test`);
    vendorUser = await user(Role.VENDOR, `seller-${tag}@route.test`);
    const [v] = (await db.query(
      `INSERT INTO vendors ("ownerId", "storeName", slug, "contactEmail", "contactPhone", address, status, "commissionRate", "routeAccountId", "routeProductId", "routeStatus")
       VALUES ($1, $2, $3, $4, '+919876543210', $5, $6, 10, $7, 'acc_prd_test', 'activated') RETURNING id`,
      [
        vendorUser.id,
        `Route Store ${tag}`,
        `route-${tag}`,
        vendorUser.email,
        JSON.stringify({ line1: '1 Rd', city: 'Kochi', state: 'Kerala', postalCode: '682001', country: 'IN' }),
        VendorStatus.APPROVED,
        `acc_${tag}`,
      ],
    )) as { id: string }[];
    vendor = {
      id: v!.id,
      storeName: 'Route Store',
      status: VendorStatus.APPROVED,
      commissionRate: 10,
      isOwner: true,
      permissions: [],
    };
    categoryId = (await app.get(CategoriesService).create({ name: `Route ${tag}` } as never)).id;
    const product = await app.get(ProductsService).create(
      vendor,
      {
        name: `Route Shirt ${tag}`,
        description: 'A plain cotton shirt for testing.',
        categoryId,
        taxRate: 0,
        submit: true,
        variants: [{ sku: `RS-${tag}`, title: 'M', price: PAISE(1000), stock: 100 }],
      } as never,
      req,
    );
    await app.get(ProductsService).approve(product.id, req);
    variantId = product.variants[0]!.id;
    addressId = (
      await app
        .get(AddressesService)
        .create(customer.id, {
          fullName: 'Anu',
          phone: '9876543210',
          line1: '2 Rd',
          city: 'Kochi',
          state: 'Kerala',
          postalCode: '682001',
          country: 'IN',
        } as never)
    ).id;
  }, 60_000);

  afterAll(async () => {
    vi.unstubAllEnvs();
    await app?.close();
  });

  it('transfers the seller share on capture, held, and offsets it in the ledger at delivery', async () => {
    const { voId } = await placeAndPay(2);
    const [t] = (await db.query(`SELECT * FROM vendor_transfers WHERE "vendorOrderId" = $1`, [voId])) as Record<
      string,
      string
    >[];
    const [vo] = (await db.query(`SELECT "vendorEarning", subtotal FROM vendor_orders WHERE id = $1`, [
      voId,
    ])) as Record<string, string>[];
    // ₹2,000 sale, 10% commission → ₹1,800 earning; TCS 0.5% + TDS 0.1% of ₹2,000 withheld = ₹12.
    expect(Number(vo!.vendorEarning)).toBe(PAISE(1800));
    expect(Number(t!.amount)).toBe(PAISE(1800) - PAISE(12));
    expect(fake.transfers.filter((x) => x.id === t!.providerTransferId)).toHaveLength(1);
    expect(fake.transfers.at(-1)!.onHold).toBe(true);

    await app
      .get(RouteService)
      .ensureTransfers((await db.query(`SELECT "orderId" FROM vendor_orders WHERE id = $1`, [voId]))[0].orderId);
    expect(fake.transfers.filter((x) => x.id === t!.providerTransferId)).toHaveLength(1); // idempotent

    const before = Date.now();
    await deliver(voId);
    const hold = fake.holds.find((h) => h.id === t!.providerTransferId)!;
    expect(hold.until * 1000).toBeGreaterThan(before + 6.9 * 86_400_000); // PAYOUT_HOLD_DAYS (7) after delivery
    const l = await ledgerFor(voId);
    expect(l.sale! + l.tcs! + l.tds! + l.route_transfer!).toBe(0); // nothing left to pay out by payout
  });

  it('reverses the returned item share before refunding, keeping the ledger at zero', async () => {
    const { orderId, voId } = await placeAndPay(2);
    await deliver(voId);
    const refundsBefore = fake.refunds.length;
    const rrId = await returnOne(orderId, voId);
    const [t] = (await db.query(
      `SELECT amount::bigint, "amountReversed"::bigint, status FROM vendor_transfers WHERE "vendorOrderId" = $1`,
      [voId],
    )) as Record<string, string>[];
    expect(Number(t!.amountReversed)).toBe(Math.round(Number(t!.amount) / 2)); // 1 of 2 identical units
    expect(t!.status).toBe('partially_reversed');
    expect(fake.refunds.length).toBe(refundsBefore + 1);
    const l = await ledgerFor(voId);
    const total = Object.values(l).reduce((a, b) => a + b, 0);
    expect(Math.abs(total)).toBeLessThanOrEqual(2); // rounding paise at most
    expect(
      (
        (await db.query(`SELECT COUNT(*)::int AS n FROM transfer_reversals WHERE "returnRequestId" = $1`, [rrId])) as {
          n: number;
        }[]
      )[0]!.n,
    ).toBe(1);
  });

  it('records a failed reversal as owed and deducts it from the next transfer', async () => {
    const { orderId, voId } = await placeAndPay(2);
    await deliver(voId);
    const balanceBefore = await sum(vendor.id);
    fake.failReversals = true;
    await returnOne(orderId, voId);
    fake.failReversals = false;
    const owed = balanceBefore - (await sum(vendor.id));
    expect(owed).toBeGreaterThan(0);
    expect(await sum(vendor.id)).toBeLessThan(0); // the seller owes the marketplace

    const owedNow = -(await sum(vendor.id));
    // Two units, so the order earns more than the debt: part is kept back, the rest is transferred.
    const next = await placeAndPay(2);
    const [t] = (await db.query(
      `SELECT amount::bigint, "recoveryDeducted"::bigint FROM vendor_transfers WHERE "vendorOrderId" = $1`,
      [next.voId],
    )) as Record<string, string>[];
    const due = PAISE(1800) - PAISE(12); // ₹1,800 earning − ₹12 TCS/TDS
    expect(owedNow).toBeLessThan(due);
    const recovered = Number(t!.recoveryDeducted);
    expect(recovered).toBe(Math.min(due, owedNow)); // the debt comes off the next transfer
    expect(Number(t!.amount)).toBe(due - recovered);
    await deliver(next.voId);
    expect(await sum(vendor.id)).toBe(-owedNow + recovered); // debt reduced by exactly what was kept back
  });

  it('reverses the whole transfer when a package is cancelled before shipping', async () => {
    const { voId } = await placeAndPay(1);
    const [t] = (await db.query(
      `SELECT "providerTransferId", amount::bigint FROM vendor_transfers WHERE "vendorOrderId" = $1`,
      [voId],
    )) as Record<string, string>[];
    await app.get(OrdersService).adminUpdateStatus(admin, voId, { status: 'cancelled', note: 'test' } as never, req);
    expect(fake.reversals.find((r) => r.id === t!.providerTransferId)?.amount).toBe(Number(t!.amount));
    const [after] = (await db.query(`SELECT status FROM vendor_transfers WHERE "vendorOrderId" = $1`, [
      voId,
    ])) as Record<string, string>[];
    expect(after!.status).toBe('reversed');
    expect(await ledgerFor(voId)).toEqual({}); // never delivered: no ledger entries at all
  });

  it('applies transfer.failed webhooks', async () => {
    const { voId } = await placeAndPay(1);
    const [t] = (await db.query(`SELECT "providerTransferId" FROM vendor_transfers WHERE "vendorOrderId" = $1`, [
      voId,
    ])) as Record<string, string>[];
    await app
      .get(RouteService)
      .applyWebhook({
        event: 'transfer.failed',
        payload: {
          transfer: {
            entity: { id: t!.providerTransferId, status: 'failed', error: { description: 'insufficient balance' } },
          },
        },
      });
    const [after] = (await db.query(`SELECT status, error FROM vendor_transfers WHERE "vendorOrderId" = $1`, [
      voId,
    ])) as Record<string, string>[];
    expect(after).toEqual({ status: 'failed', error: 'insufficient balance' });
    await deliver(voId);
    expect((await ledgerFor(voId)).route_transfer).toBeUndefined(); // failed transfer → paid by payout instead
  });

  // ---------------- cancelling some items before shipping ----------------

  const itemOf = async (voId: string) =>
    ((await db.query(`SELECT id FROM order_items WHERE "vendorOrderId" = $1`, [voId])) as { id: string }[])[0]!.id;
  const stock = async () =>
    Number(((await db.query(`SELECT stock FROM product_variants WHERE id = $1`, [variantId])) as { stock: number }[])[0]!.stock);
  const pkg = async (voId: string) =>
    ((await db.query(
      `SELECT status, subtotal::bigint, total::bigint, "cancelledAmount"::bigint, "refundAmount"::bigint, "vendorEarning"::bigint, "commissionAmount"::bigint
       FROM vendor_orders WHERE id = $1`,
      [voId],
    )) as Record<string, string>[])[0]!;
  const transfer = async (voId: string) =>
    ((await db.query(`SELECT amount::bigint, "amountReversed"::bigint FROM vendor_transfers WHERE "vendorOrderId" = $1`, [voId])) as Record<string, string>[])[0]!;
  const cancel = (voId: string, orderItemId: string, quantity: number) =>
    app.get(OrdersService).customerCancelItems(customer, voId, { items: [{ orderItemId, quantity }], reason: 'Ordered one too many' }, req);

  it('cancels one unit before shipping: stock back, refund, seller share reversed, ledger still balances', async () => {
    const { voId } = await placeAndPay(3);
    const t0 = await transfer(voId);
    const stockBefore = await stock();
    const refundsBefore = fake.refunds.length;

    const r = await cancel(voId, await itemOf(voId), 1);
    expect(r).toMatchObject({ cancelledPackage: false, amount: PAISE(1000), refundStatus: 'processed' });

    const p = await pkg(voId);
    expect(Number(p.subtotal)).toBe(PAISE(2000));
    expect(Number(p.total)).toBe(PAISE(3000)); // what was charged
    expect(Number(p.cancelledAmount)).toBe(PAISE(1000));
    expect(Number(p.refundAmount)).toBe(PAISE(1000));
    expect(Number(p.vendorEarning)).toBe(PAISE(1800)); // 10% commission on the ₹2,000 left
    expect(await stock()).toBe(stockBefore + 1);
    expect(fake.refunds.slice(refundsBefore)).toEqual([expect.objectContaining({ amount: PAISE(1000) })]);
    const t1 = await transfer(voId);
    expect(Number(t1.amountReversed)).toBe(Math.round(Number(t0.amount) / 3));
    const [line] = (await db.query(`SELECT quantity, "cancelledQuantity" FROM order_items WHERE "vendorOrderId" = $1`, [voId])) as { quantity: number; cancelledQuantity: number }[];
    expect(line).toEqual({ quantity: 2, cancelledQuantity: 1 });

    await deliver(voId);
    const l = await ledgerFor(voId);
    expect(l.sale).toBe(PAISE(1800));
    expect(l.sale! + l.tcs! + l.tds! + l.route_transfer!).toBe(0); // the reduced transfer covers the reduced sale
  });

  it('measures a second cancellation against the original transfer (no over-reversal)', async () => {
    const { voId } = await placeAndPay(4);
    const t0 = await transfer(voId);
    const item = await itemOf(voId);
    await cancel(voId, item, 1);
    await cancel(voId, item, 1);
    const t = await transfer(voId);
    expect(Math.abs(Number(t.amountReversed) - Number(t0.amount) / 2)).toBeLessThanOrEqual(1);
    const p = await pkg(voId);
    expect(Number(p.cancelledAmount)).toBe(PAISE(2000));
    expect(Number(p.vendorEarning)).toBe(PAISE(1800));
    await deliver(voId);
    const l = await ledgerFor(voId);
    expect(Math.abs(l.sale! + l.tcs! + l.tds! + l.route_transfer!)).toBeLessThanOrEqual(1);
  });

  it('cancelling the last units cancels the package and refunds exactly what was paid, once', async () => {
    const { voId } = await placeAndPay(2);
    const item = await itemOf(voId);
    const refundsBefore = fake.refunds.length;
    await cancel(voId, item, 1);
    const r = await cancel(voId, item, 1);
    expect(r).toMatchObject({ cancelledPackage: true });
    const p = await pkg(voId);
    expect(p.status).toBe('cancelled');
    const refunded = fake.refunds.slice(refundsBefore).reduce((s, x) => s + x.amount, 0);
    expect(refunded).toBe(PAISE(2000));
    expect(Number(p.refundAmount)).toBe(PAISE(2000));
  });

  it("refuses once the package has shipped, and for more units than are left", async () => {
    const { voId } = await placeAndPay(2);
    const item = await itemOf(voId);
    await expect(cancel(voId, item, 3)).rejects.toThrow(/Only 2/);
    for (const status of ['confirmed', 'processing', 'shipped'])
      await app.get(OrdersService).adminUpdateStatus(admin, voId, { status, ...(status === 'shipped' ? { carrier: 'Test', trackingNumber: 'AWB2' } : {}) } as never, req);
    await expect(app.get(OrdersService).adminCancelItems(admin, voId, { items: [{ orderItemId: item, quantity: 1 }], reason: 'Too late' }, req)).rejects.toThrow(/can't be cancelled/);
    expect(Number((await pkg(voId)).cancelledAmount)).toBe(0);
  });

  it("another customer can't cancel items in someone else's order", async () => {
    const { voId } = await placeAndPay(2);
    const stranger = { ...customer, id: randomUUID() };
    await expect(
      app.get(OrdersService).customerCancelItems(stranger, voId, { items: [{ orderItemId: await itemOf(voId), quantity: 1 }], reason: 'Not mine' }, req),
    ).rejects.toThrow(/not found/i);
  });

  // ---------------- same item from several sellers (product groups) ----------------

  it('groups listings from two sellers, ranks them, refuses a seller twice, and dissolves on unlink', async () => {
    const groups = app.get(ProductGroupsService);
    const products = app.get(ProductsService);
    const [{ productId: mine }] = (await db.query(`SELECT "productId" FROM product_variants WHERE id = $1`, [variantId])) as { productId: string }[];
    const tag = randomUUID().slice(0, 6);
    const ownerB = (
      (await db.query(
        `INSERT INTO users (email, "firstName", role, "passwordHash", "passwordChangedAt", "emailVerifiedAt") VALUES ($1, 'B', 'vendor', 'x', now(), now()) RETURNING id`,
        [`seller-b-${tag}@route.test`],
      )) as { id: string }[]
    )[0]!.id;
    const vendorB = (
      (await db.query(
        `INSERT INTO vendors ("ownerId", "storeName", slug, "contactEmail", "contactPhone", address, status, "commissionRate")
         VALUES ($1, $2, $3, $4, '+919876543211', $5, 'approved', 10) RETURNING id`,
        [ownerB, `Cheaper Store ${tag}`, `cheaper-${tag}`, `seller-b-${tag}@route.test`, JSON.stringify({ line1: '3 Rd', city: 'Kochi', state: 'Kerala', postalCode: '682001', country: 'IN' })],
      )) as { id: string }[]
    )[0]!.id;
    const ctxB = { id: vendorB, storeName: 'Cheaper', status: VendorStatus.APPROVED, commissionRate: 10, isOwner: true, permissions: [] } as VendorContext;
    const theirs = await products.create(ctxB, { name: `Route Shirt ${tag}`, description: 'The same plain cotton shirt.', categoryId, taxRate: 0, submit: true, variants: [{ sku: `RB-${tag}`, title: 'M', price: PAISE(900), stock: 5 }] } as never, req);
    await products.approve(theirs.id, req);
    const second = await products.create(vendor, { name: `Route Shirt copy ${tag}`, description: 'A second listing by the same seller.', categoryId, taxRate: 0, submit: true, variants: [{ sku: `RC-${tag}`, title: 'M', price: PAISE(1000), stock: 5 }] } as never, req);

    const linked = await groups.link(admin, mine, theirs.id);
    expect(linked.members).toHaveLength(2);
    const { sellers } = await groups.sellers(mine);
    expect(sellers.map((s) => s.productId)).toEqual([theirs.id, mine]); // ₹900 beats ₹1,000
    expect(sellers[0]).toMatchObject({ rank: 1, bestPrice: true, inStock: true, price: PAISE(900) });
    expect((await groups.sellers(theirs.slug)).sellers).toHaveLength(2); // by slug too

    await expect(groups.link(admin, theirs.id, second.id)).rejects.toThrow(/two listings/);
    await groups.unlink(admin, theirs.id);
    const [{ g }] = (await db.query(`SELECT "groupId" AS g FROM products WHERE id = $1`, [mine])) as { g: string | null }[];
    expect(g).toBeNull(); // a group of one is dissolved
    expect((await groups.sellers(mine)).sellers).toEqual([]);
  });

  // ---------------- flash sales (run last: they change the shared variant's price, then restore it) ----------------

  const variantPrices = async (id = variantId) =>
    ((await db.query(`SELECT "vendorPrice"::bigint AS vp, price::bigint AS p FROM product_variants WHERE id = $1`, [id])) as { vp: string; p: string }[]).map((r) => ({ vendorPrice: Number(r.vp), price: Number(r.p) }))[0]!;
  const liveSale = (title: string) =>
    app.get(FlashSalesService).create(admin, { title, slug: `${title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${randomUUID().slice(0, 6)}`, startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(), minDiscountPercent: 10 } as never);

  it('flash sale: applies the sale price, blocks price edits, enforces the quantity limit, then restores the price', async () => {
    const sales = app.get(FlashSalesService);
    const before = await variantPrices();
    expect(before.vendorPrice).toBe(PAISE(1000));
    const sale = await liveSale('Weekend Flash');

    await expect(sales.join(vendor, sale.id, { variantId, salePrice: PAISE(950) } as never)).rejects.toThrow(/at least 10%/);
    await sales.join(vendor, sale.id, { variantId, salePrice: PAISE(800), quantityLimit: 2 } as never); // join runs the job
    expect(await variantPrices()).toEqual({ vendorPrice: PAISE(800), price: PAISE(800) });
    const active = await sales.publicActive();
    expect(active.sales.find((s) => s.id === sale.id)?.items.map((i) => i.price)).toEqual([PAISE(800)]);

    // The seller can't change the price or MRP mid-sale, through any path.
    const sku = ((await db.query(`SELECT sku FROM product_variants WHERE id = $1`, [variantId])) as { sku: string }[])[0]!.sku;
    const err = await app.get(ProductsService).bulkPriceStock(vendor, [{ sku, price: PAISE(700) }] as never, req).catch((e: unknown) => e);
    expect(isFlashSaleLock(err)).toBe(true);

    // Two units at the sale price, then the third checkout fails instead of overselling.
    const { voId } = await placeAndPay(2);
    expect(Number((await pkg(voId)).subtotal)).toBe(PAISE(1600));
    await expect(placeAndPay(1)).rejects.toThrow(/flash-sale quantity/);

    const t = await sales.tick();
    expect(t.ended).toBeGreaterThanOrEqual(1);
    expect(await variantPrices()).toEqual(before);
    const [item] = (await db.query(`SELECT state, "endReason", "soldCount" FROM flash_sale_items WHERE "saleId" = $1`, [sale.id])) as Record<string, unknown>[];
    expect(item).toEqual({ state: 'ended', endReason: 'sold_out', soldCount: 2 });
    // Orders placed during the sale keep the sale price.
    expect(Number((await pkg(voId)).subtotal)).toBe(PAISE(1600));
  });

  it('flash sale: cancelling a live sale puts the price back at once', async () => {
    const sales = app.get(FlashSalesService);
    const before = await variantPrices();
    const sale = await liveSale('Cancelled Flash');
    await sales.join(vendor, sale.id, { variantId, salePrice: PAISE(500) } as never);
    expect((await variantPrices()).vendorPrice).toBe(PAISE(500));
    const after = await sales.cancel(admin, sale.id);
    expect(after.phase).toBe('cancelled');
    expect(await variantPrices()).toEqual(before);
    // Once restored, normal price edits work again.
    const sku = ((await db.query(`SELECT sku FROM product_variants WHERE id = $1`, [variantId])) as { sku: string }[])[0]!.sku;
    await app.get(ProductsService).bulkPriceStock(vendor, [{ sku, price: PAISE(1000) }] as never, req);
  });

  // ---------------- sponsored products ----------------

  it('sponsored products: serves within budget, charges each visitor once, never the seller, and bills the ledger once', async () => {
    const ads = app.get(SponsoredService);
    const [{ productId: mine }] = (await db.query(`SELECT "productId" FROM product_variants WHERE id = $1`, [variantId])) as { productId: string }[];
    const { id: campaignId } = await ads.create(vendor, vendorUser, { productId: mine, name: 'Shirt promo', bidPerClick: PAISE(5), dailyBudget: PAISE(15) } as never);
    const balanceBefore = await sum(vendor.id);

    // Search: every word must be in the title or tags; unrelated searches get no ad.
    const bySearch = await ads.serve({ search: 'route SHIRT', limit: 2 } as never);
    expect(bySearch.items.map((i) => (i.product as { id: string }).id)).toContain(mine);
    expect((await ads.serve({ search: 'garden hose', limit: 2 } as never)).items).toEqual([]);

    const served = await ads.serve({ categoryId, limit: 2 } as never);
    expect(served.items.map((i) => (i.product as { id: string }).id)).toContain(mine);
    const token = served.items.find((i) => (i.product as { id: string }).id === mine)!.token;
    const anon = (ua: string) => { headers['user-agent'] = ua; return undefined; };

    expect(await ads.click(token, customer, req)).toEqual({ charged: true });
    expect(await ads.click(token, customer, req)).toEqual({ charged: false }); // repeat today: free
    expect(await ads.click(token, vendorUser, req)).toEqual({ charged: false }); // the seller's own click
    expect(await ads.click(token, anon('Browser A'), req)).toEqual({ charged: true });
    expect(await ads.click(token, anon('Browser B'), req)).toEqual({ charged: true }); // ₹15: budget reached
    expect(await ads.click(token, anon('Browser C'), req)).toEqual({ charged: false }); // over budget: not charged
    expect(await ads.click('forged.token', customer, req)).toEqual({ charged: false });
    delete headers['user-agent'];

    const [stats] = (await db.query(`SELECT impressions, clicks, spend::bigint AS spend FROM ad_daily_stats WHERE "campaignId" = $1`, [campaignId])) as { impressions: number; clicks: number; spend: string }[];
    expect(stats!.impressions).toBe(2); // the search and the category request
    expect(Number(stats!.spend)).toBe(PAISE(15));
    expect((await ads.serve({ categoryId, limit: 2 } as never)).items.map((i) => (i.product as { id: string }).id)).not.toContain(mine); // budget spent

    // The day closes: spend is posted once, as a debit on the seller's ledger.
    await db.query(`UPDATE ad_daily_stats SET day = day - 1 WHERE "campaignId" = $1`, [campaignId]);
    await ads.postSpend();
    await ads.postSpend();
    expect((await sum(vendor.id)) - balanceBefore).toBe(-PAISE(15));
    const entries = (await db.query(`SELECT amount::bigint AS amount FROM vendor_ledger_entries WHERE "vendorId" = $1 AND type = 'advertising'`, [vendor.id])) as { amount: string }[];
    expect(entries.map((e) => Number(e.amount))).toEqual([-PAISE(15)]);
  });

  // ---------------- AI instructions and recommendation analytics ----------------

  it('AI instructions are versioned, the latest applies, and clearing restores the built-in prompt', async () => {
    const gov = app.get(AiGovernance);
    const start = (await gov.promptHistory('aiListing'))[0]?.version ?? 0; // re-runs on the same database
    expect((await gov.saveInstructions('aiListing', 'Say "kurta".', admin.id)).version).toBe(start + 1);
    expect((await gov.saveInstructions('aiListing', 'Say "kurta set".', admin.id, 'wording')).version).toBe(start + 2);
    expect(await gov.systemPrompt('aiListing', 'BASE')).toContain('Say "kurta set".');
    expect((await gov.promptHistory('aiListing')).slice(0, 2).map((h) => h.version)).toEqual([start + 2, start + 1]);
    await gov.saveInstructions('aiListing', '', admin.id, 'cleared');
    expect(await gov.systemPrompt('aiListing', 'BASE')).toBe('BASE');
  });

  it('recommendation events are aggregated per surface and day, capped per request', async () => {
    const recs = app.get(RecommendationEventsController);
    await db.query(`DELETE FROM rec_daily_stats`); // throwaway test database: start from zero
    await recs.record({ events: [{ surface: 'pdp_similar', type: 'view' }, { surface: 'pdp_similar', type: 'click' }, { surface: 'assistant', type: 'view' }] } as never);
    await recs.record({ events: Array.from({ length: 20 }, () => ({ surface: 'pdp_similar', type: 'view' })) } as never);
    const rows = (await db.query(`SELECT surface, views, clicks FROM rec_daily_stats ORDER BY surface`)) as { surface: string; views: number; clicks: number }[];
    expect(rows).toEqual([{ surface: 'assistant', views: 1, clicks: 0 }, { surface: 'pdp_similar', views: 6, clicks: 1 }]);
  });

  // ---------------- browser push (last: no notification may fire while these fake subscriptions exist) ----------------

  it('push subscriptions: stored per browser, capped at 10 per account, moved on re-subscribe, removed on unsubscribe', async () => {
    const push = app.get(PushService);
    expect(push.publicKey).toBeTruthy();
    const sub = (n: number) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${customer.id}-${n}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
    for (let n = 0; n < 11; n++) await push.subscribe(customer.id, sub(n), 'e2e');
    const mine = async (id: string) => ((await db.query(`SELECT endpoint FROM push_subscriptions WHERE "userId" = $1 ORDER BY endpoint`, [id])) as { endpoint: string }[]).map((r) => r.endpoint);
    expect(await mine(customer.id)).toHaveLength(10);
    expect(await mine(customer.id)).not.toContain(sub(0).endpoint); // the oldest was dropped

    await push.subscribe(admin.id, sub(5), 'e2e'); // the same browser, now signed in as someone else
    expect(await mine(admin.id)).toEqual([sub(5).endpoint]);
    expect(await mine(customer.id)).toHaveLength(9);

    await push.unsubscribe(admin.id, sub(5).endpoint);
    expect(await mine(admin.id)).toEqual([]);
    await Promise.all(Array.from({ length: 15 }, (_, i) => push.subscribe(customer.id, sub(i + 11))));
    expect(await mine(customer.id)).toHaveLength(10);
    await db.query(`DELETE FROM push_subscriptions WHERE "userId" = $1`, [customer.id]);
  });
});

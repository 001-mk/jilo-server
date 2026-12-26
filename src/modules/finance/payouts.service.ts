import { NotificationsService } from '../notifications/notifications.module.js';
import { recordIntegrationFailure } from '../trust/integration-monitor.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource, In, LessThan, type FindOptionsWhere } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { VendorStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { decryptField } from '../../common/utils/crypto.util.js';
import { paginate, type PaginationQueryDto } from '../../common/utils/pagination.js';
import { AuditService } from '../audit/audit.service.js';
import { WebhookDedupService } from '../infra/webhook-dedup.service.js';
import { MailService } from '../mail/mail.service.js';
import { Vendor } from '../vendors/vendor.entity.js';
import { LedgerEntry, LedgerEntryType } from './ledger-entry.entity.js';
import { LedgerService } from './ledger.service.js';
import { Payout, PayoutMode, PayoutState } from './payout.entity.js';
import { RazorpayXService, type BankDetails, type RazorpayXPayout } from './razorpayx.service.js';

/** No payouts for this long after bank details change: time for the owner to notice a takeover. */
export const BANK_CHANGE_COOLDOWN_MS = 48 * 60 * 60 * 1000;

interface RazorpayXWebhook {
  event: string;
  payload?: { payout?: { entity?: RazorpayXPayout } };
}

/** Paise → "₹1,234.50" for messages sellers read. */
const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
const istTime = (d: Date) =>
  d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST';

@Injectable()
export class PayoutsService {
  private readonly logger = new Logger(PayoutsService.name);
  private readonly minAmount: number;
  private readonly approvalThreshold: number;
  private readonly currency: string;
  private readonly encryptionKey: Buffer;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly ledger: LedgerService,
    private readonly razorpayx: RazorpayXService,
    private readonly dedup: WebhookDedupService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    config: ConfigService<AppConfig, true>,
  ) {
    const commerce = config.get('commerce', { infer: true });
    this.minAmount = commerce.payoutMinAmount;
    this.approvalThreshold = commerce.payoutApprovalThreshold;
    this.currency = commerce.currency;
    this.encryptionKey = config.get('encryptionKey', { infer: true });
  }

  /** Smallest payout a seller may request (minor units). */
  get minimum(): number {
    return this.minAmount;
  }

  /** A payout is waiting or being sent (only one at a time per store). */
  hasOpen(vendorId: string): Promise<boolean> {
    return this.dataSource.manager.exists(Payout, {
      where: { vendorId, status: In([PayoutState.PENDING, PayoutState.PROCESSING]) },
    });
  }

  /**
   * Creates a payout of `amount` (default: the whole available balance) and debits the ledger
   * in the same transaction. With RazorpayX the transfer starts immediately.
   */
  async create(vendorId: string, actor: AuthUser, amount: number | undefined, note: string | undefined, req: Request) {
    const payout = await this.dataSource.transaction(async (manager) => {
      await this.ledger.lockVendor(manager, vendorId);
      const vendor = await manager.findOne(Vendor, {
        where: { id: vendorId },
        select: { id: true, status: true, bankAccountEncrypted: true, bankAccountUpdatedAt: true },
      });
      if (!vendor) throw new NotFoundException('Vendor not found');
      if (vendor.status !== VendorStatus.APPROVED)
        throw new BadRequestException('Payouts are only made to active stores');
      if (!vendor.bankAccountEncrypted) throw new BadRequestException('Add a payout bank account first');
      if (vendor.bankAccountUpdatedAt && Date.now() - vendor.bankAccountUpdatedAt.getTime() < BANK_CHANGE_COOLDOWN_MS) {
        const until = new Date(vendor.bankAccountUpdatedAt.getTime() + BANK_CHANGE_COOLDOWN_MS);
        throw new ForbiddenException(`Payouts are paused after a bank account change, until ${istTime(until)}`);
      }
      const open = await manager.exists(Payout, {
        where: { vendorId, status: In([PayoutState.PENDING, PayoutState.PROCESSING]) },
      });
      if (open) throw new ConflictException('A payout is already in progress for this store');

      const { available } = await this.ledger.balance(vendorId, manager);
      const value = amount ?? available;
      if (value < this.minAmount) {
        throw new BadRequestException(
          `The minimum payout is ${rupees(this.minAmount)} (available: ${rupees(available)})`,
        );
      }
      if (value > available) throw new BadRequestException(`Only ${rupees(available)} is available for payout`);

      const created = await manager.save(
        manager.create(Payout, {
          vendorId,
          amount: value,
          currency: this.currency,
          mode: this.razorpayx.enabled ? PayoutMode.RAZORPAYX : PayoutMode.MANUAL,
          note: note ?? null,
          requestedById: actor.id,
          approvalStatus: this.approvalThreshold > 0 && value >= this.approvalThreshold ? 'pending' : 'not_required',
        }),
      );
      await this.ledger.post(manager, {
        vendorId,
        type: LedgerEntryType.PAYOUT,
        amount: -value,
        payoutId: created.id,
        note: `Payout ${created.id}`,
        createdById: actor.id,
      });
      return created;
    });

    this.audit.record({
      action: 'finance.payout_created',
      entityType: 'payout',
      entityId: payout.id,
      metadata: { vendorId, amount: payout.amount },
      req,
    });
    if (payout.approvalStatus === 'pending') {
      void this.notifications.toStaff({
        type: 'payout.approval',
        title: 'Payout waiting for a second approval',
        body: `₹${(payout.amount / 100).toLocaleString('en-IN')} payout needs approval by another finance team member.`,
        link: '/finance?tab=payouts',
      });
    } else if (payout.mode === PayoutMode.RAZORPAYX) await this.dispatch(payout.id);
    return this.get(payout.id);
  }

  /** Second person approves a large payout; RazorpayX payouts are then sent. */
  async approve(id: string, actor: AuthUser, req: Request) {
    const payout = await this.dataSource.getRepository(Payout).findOneBy({ id });
    if (!payout) throw new NotFoundException('Payout not found');
    if (payout.approvalStatus !== 'pending' || payout.status !== PayoutState.PENDING) {
      throw new BadRequestException('This payout is not waiting for approval');
    }
    if (payout.requestedById === actor.id)
      throw new ForbiddenException('Another finance team member must approve a payout you created');
    const { affected } = await this.dataSource
      .getRepository(Payout)
      .update(
        { id, approvalStatus: 'pending' },
        { approvalStatus: 'approved', approvedById: actor.id, approvedAt: new Date() },
      );
    if (!affected) throw new ConflictException('Already approved');
    this.audit.record({
      action: 'finance.payout_approved',
      entityType: 'payout',
      entityId: id,
      metadata: { amount: payout.amount },
      req,
    });
    if (payout.mode === PayoutMode.RAZORPAYX) await this.dispatch(id);
    return this.get(id);
  }

  /** Sends a pending RazorpayX payout. Safe to call repeatedly (idempotency key = our payout id). */
  async dispatch(payoutId: string): Promise<void> {
    const payout = await this.dataSource.getRepository(Payout).findOneBy({ id: payoutId });
    if (!payout || payout.status !== PayoutState.PENDING || payout.mode !== PayoutMode.RAZORPAYX) return;
    if (payout.approvalStatus === 'pending') return;
    try {
      const fundAccountId = await this.ensureFundAccount(payout.vendorId);
      const result = await this.razorpayx.createPayout(payout.id, fundAccountId, payout.amount, payout.currency);
      await this.dataSource.getRepository(Payout).update(payout.id, {
        providerPayoutId: result.id,
        status: PayoutState.PROCESSING,
        failureReason: null,
      });
      await this.applyProviderStatus(payout.id, result);
    } catch (err) {
      // Network errors and 5xx are retried by the cron; nothing is lost thanks to the idempotency key.
      const message = (err as Error).message.slice(0, 300);
      this.logger.error(`Payout ${payout.id} dispatch failed: ${message}`);
      recordIntegrationFailure('razorpayx', 'payout', message, payout.id);
      await this.dataSource.getRepository(Payout).update(payout.id, { failureReason: message });
    }
  }

  async handleRazorpayXWebhook(
    rawBody: Buffer | undefined,
    signature: string | undefined,
    eventId: string | undefined,
  ) {
    if (!rawBody || !signature || !this.razorpayx.verifyWebhookSignature(rawBody, signature)) {
      throw new ForbiddenException('Invalid webhook signature');
    }
    const event = JSON.parse(rawBody.toString('utf8')) as RazorpayXWebhook;
    const entity = event.payload?.payout?.entity;
    if (!entity?.id) return { received: true };

    await this.dedup.once('razorpayx', eventId, event.event, async () => {
      const payout = await this.dataSource.getRepository(Payout).findOne({
        where: [{ providerPayoutId: entity.id }, ...(entity.reference_id ? [{ id: entity.reference_id }] : [])],
      });
      if (payout) await this.applyProviderStatus(payout.id, entity);
    });
    return { received: true };
  }

  /** Finance staff confirm a manual bank transfer. */
  async markPaid(id: string, reference: string, req: Request) {
    const { affected } = await this.dataSource
      .getRepository(Payout)
      .update(
        { id, status: PayoutState.PENDING, mode: PayoutMode.MANUAL, approvalStatus: In(['not_required', 'approved']) },
        { status: PayoutState.PAID, reference, paidAt: new Date() },
      );
    if (!affected)
      throw new BadRequestException('Only pending manual payouts that are approved (if needed) can be marked paid');
    this.audit.record({
      action: 'finance.payout_paid',
      entityType: 'payout',
      entityId: id,
      metadata: { reference },
      req,
    });
    await this.notifyPaid(id);
    return this.get(id);
  }

  /** Cancels a payout that has not been sent yet; the amount returns to the vendor balance. */
  async cancel(id: string, actor: AuthUser, req: Request) {
    const payout = await this.dataSource.getRepository(Payout).findOneBy({ id });
    if (!payout) throw new NotFoundException('Payout not found');
    if (payout.status !== PayoutState.PENDING || payout.providerPayoutId) {
      throw new BadRequestException('Only payouts that have not been sent can be cancelled');
    }
    await this.reverse(payout.id, PayoutState.CANCELLED, 'Cancelled by finance', actor.id);
    this.audit.record({ action: 'finance.payout_cancelled', entityType: 'payout', entityId: id, req });
    return this.get(id);
  }

  async list(query: PaginationQueryDto & { status?: PayoutState }, vendorId?: string) {
    const where: FindOptionsWhere<Payout> = {};
    if (vendorId) where.vendorId = vendorId;
    if (query.status) where.status = query.status;
    const [items, total] = await this.dataSource.getRepository(Payout).findAndCount({
      where,
      relations: { vendor: true },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(
      items.map(({ vendor, ...p }) => ({
        ...p,
        vendor: vendor ? { id: vendor.id, storeName: vendor.storeName } : undefined,
      })),
      total,
      query,
    );
  }

  async get(id: string, vendorId?: string) {
    const payout = await this.dataSource.getRepository(Payout).findOneBy({ id, ...(vendorId ? { vendorId } : {}) });
    if (!payout) throw new NotFoundException('Payout not found');
    const entries = await this.dataSource
      .getRepository(LedgerEntry)
      .find({ where: { payoutId: id }, order: { createdAt: 'ASC' } });
    return { ...payout, ledger: entries };
  }

  /** Retries RazorpayX payouts whose dispatch failed transiently. */
  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'retry-payouts' })
  async retryStuck(): Promise<void> {
    if (!this.razorpayx.enabled) return;
    const stuck = await this.dataSource.getRepository(Payout).find({
      where: {
        status: PayoutState.PENDING,
        mode: PayoutMode.RAZORPAYX,
        createdAt: LessThan(new Date(Date.now() - 2 * 60_000)),
      },
      take: 20,
    });
    for (const p of stuck) await this.dispatch(p.id);
  }

  // ---------------------------------------------------------------------------

  private async applyProviderStatus(payoutId: string, entity: RazorpayXPayout): Promise<void> {
    const status = entity.status;
    if (status === 'processed') {
      const { affected } = await this.dataSource
        .getRepository(Payout)
        .update(
          { id: payoutId, status: In([PayoutState.PENDING, PayoutState.PROCESSING]) },
          { status: PayoutState.PAID, reference: entity.utr ?? null, paidAt: new Date() },
        );
      if (affected) await this.notifyPaid(payoutId);
    } else if (['failed', 'reversed', 'rejected', 'cancelled'].includes(status)) {
      const reason = entity.status_details?.description ?? entity.failure_reason ?? status;
      await this.reverse(payoutId, PayoutState.FAILED, `RazorpayX: ${reason}`.slice(0, 300), null);
    }
  }

  /** Marks the payout failed/cancelled and credits the amount back, exactly once. */
  private async reverse(payoutId: string, state: PayoutState, reason: string, actorId: string | null): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const payout = await manager.findOne(Payout, { where: { id: payoutId }, lock: { mode: 'pessimistic_write' } });
      if (!payout || [PayoutState.FAILED, PayoutState.CANCELLED].includes(payout.status)) return;
      await manager.update(Payout, payout.id, { status: state, failureReason: reason });
      await this.ledger.post(manager, {
        vendorId: payout.vendorId,
        type: LedgerEntryType.PAYOUT_REVERSAL,
        amount: payout.amount,
        payoutId: payout.id,
        note: reason,
        createdById: actorId,
      });
    });
    this.audit.record({
      action: 'finance.payout_reversed',
      entityType: 'payout',
      entityId: payoutId,
      metadata: { reason },
    });
  }

  private async ensureFundAccount(vendorId: string): Promise<string> {
    const repo = this.dataSource.getRepository(Vendor);
    const vendor = await repo.findOneOrFail({
      where: { id: vendorId },
      select: {
        id: true,
        storeName: true,
        contactEmail: true,
        contactPhone: true,
        bankAccountEncrypted: true,
        razorpayxContactId: true,
        razorpayxFundAccountId: true,
      },
    });
    if (vendor.razorpayxFundAccountId) return vendor.razorpayxFundAccountId;
    if (!vendor.bankAccountEncrypted) throw new Error('Vendor has no bank account');

    const contactId = vendor.razorpayxContactId ?? (await this.razorpayx.createContact(vendor));
    const bank = JSON.parse(decryptField(vendor.bankAccountEncrypted, this.encryptionKey)) as BankDetails;
    const fundAccountId = await this.razorpayx.createFundAccount(contactId, bank);
    await repo.update(vendorId, { razorpayxContactId: contactId, razorpayxFundAccountId: fundAccountId });
    return fundAccountId;
  }

  private async notifyPaid(payoutId: string): Promise<void> {
    const payout = await this.dataSource
      .getRepository(Payout)
      .findOne({ where: { id: payoutId }, relations: { vendor: true } });
    if (!payout) return;
    this.mail.sendGeneric(payout.vendor.contactEmail, 'Payout sent', {
      audience: 'seller',
      title: 'Your payout is on its way',
      paragraphs: [
        'Your earnings have been sent to your bank account. Most banks show the money within a few hours (up to one working day).',
      ],
      details: [
        { label: 'Amount', value: `₹${(payout.amount / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}` },
        { label: 'Bank account', value: `•••• ${payout.vendor.bankAccountLast4 ?? '****'}` },
        ...(payout.reference ? [{ label: 'Bank reference (UTR)', value: payout.reference }] : []),
      ],
      actionUrl: `${this.mail.appUrl('seller')}/store/earnings`,
      actionLabel: 'See earnings',
    });
  }
}

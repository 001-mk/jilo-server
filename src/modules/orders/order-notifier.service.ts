import { Injectable, Logger } from '@nestjs/common';
import { REVIEW_AT, shouldHold } from '../../common/risk.js';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { VendorOrderStatus } from '../../common/enums.js';
import { MailService } from '../mail/mail.service.js';
import { MessagingService } from '../messaging/messaging.module.js';
import { NotificationsService } from '../notifications/notifications.module.js';
import { Order } from './entities/order.entity.js';

/** Statuses worth a text message (others are email only). */
const SMS_TEXT: Partial<
  Record<VendorOrderStatus, (n: string, carrier?: string | null, tracking?: string | null) => string>
> = {
  shipped: (n, carrier, tracking) =>
    `Order ${n} has shipped${carrier ? ` with ${carrier}` : ''}${tracking ? ` (AWB ${tracking})` : ''}.`,
  out_for_delivery: (n) => `Order ${n} is out for delivery today.`,
  delivered: (n) => `Order ${n} was delivered. Enjoy!`,
  cancelled: (n) => `Order ${n} was cancelled. Any online payment will be refunded.`,
};

/** Order emails and texts, sent after the database transaction has committed. Never throws. */
@Injectable()
export class OrderNotifier {
  private readonly logger = new Logger(OrderNotifier.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly mail: MailService,
    private readonly notifications: NotificationsService,
    private readonly messaging: MessagingService,
  ) {}

  orderPlaced(orderId: string): void {
    void this.dataSource
      .getRepository(Order)
      .findOne({ where: { id: orderId }, relations: { vendorOrders: { vendor: true } } })
      .then((order) => {
        if (!order) return;
        this.mail.sendOrderPlaced(
          order.contactEmail,
          order.orderNumber,
          order.id,
          `₹${(order.grandTotal / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`,
        );
        this.messaging.orderUpdate(
          order.shippingAddress?.phone,
          `Thanks! Order ${order.orderNumber} is placed. We'll text you when it ships.`,
          order.id,
        );
        if (order.riskScore >= REVIEW_AT) {
          const held = shouldHold(order.riskScore, order.paymentMethod);
          void this.notifications.toStaff({
            type: 'order.risk',
            title: `${held ? 'On hold' : 'Check'}: order ${order.orderNumber} (risk ${order.riskScore})`,
            body: order.riskReasons.join(' · '),
            link: `/orders?attention=risk&id=${order.id}`,
          });
          // Held cash-on-delivery orders reach sellers only after staff clear them.
          if (held) return;
        }
        this.notifySellers(order);
      })
      .catch((err: Error) => this.logger.error(`orderPlaced notification failed: ${err.message}`));
  }

  /** "New order" for each seller in the order (also sent when staff release a held order). */
  notifySellers(order: Pick<Order, 'vendorOrders'>): void {
    for (const vo of order.vendorOrders) {
      this.mail.sendVendorNewOrder(vo.vendor.contactEmail, vo.vendorOrderNumber, vo.id);
      void this.notifications.toUser(vo.vendor.ownerId, {
        type: 'order.new',
        title: `New order ${vo.vendorOrderNumber}`,
        body: 'Confirm and pack it to keep your dispatch time low.',
        link: `/orders?id=${vo.id}`,
      });
    }
  }

  /** Some items of a package were cancelled before shipping; the rest still comes. */
  itemsCancelled(
    order: Pick<Order, 'id' | 'userId' | 'paymentMethod' | 'shippingAddress'>,
    vendorOrderNumber: string,
    summary: string,
    amountPaise: number,
  ): void {
    const rupees = (amountPaise / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 });
    const money = order.paymentMethod === 'cod' ? `You'll pay ₹${rupees} less on delivery.` : `₹${rupees} is being refunded to your original payment method.`;
    void this.notifications.toUser(order.userId, {
      type: 'order.items_cancelled',
      title: `Items cancelled in ${vendorOrderNumber}`,
      body: `${summary}. ${money} The rest of your package is on its way.`,
      link: `/my-profile/my-order/order-details?id=${order.id}`,
    });
    this.messaging.orderUpdate(order.shippingAddress?.phone, `${vendorOrderNumber}: ${summary} cancelled. ${money}`.slice(0, 300), order.id);
  }

  statusChanged(
    contactEmail: string,
    vendorOrderNumber: string,
    status: VendorOrderStatus,
    sms?: { phone?: string | null; orderId: string; tracking?: string | null; carrier?: string | null },
  ): void {
    this.mail.sendOrderStatus(contactEmail, vendorOrderNumber, status, sms?.orderId);
    const text = SMS_TEXT[status]?.(vendorOrderNumber, sms?.carrier, sms?.tracking);
    if (text && sms) this.messaging.orderUpdate(sms.phone, text, sms.orderId);
  }
}

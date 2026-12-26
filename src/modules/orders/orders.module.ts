import { Module } from '@nestjs/common';
import { ItemCancellationController } from './item-cancel.controller.js';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AddressesModule } from '../addresses/addresses.module.js';
import { CartItem } from '../cart/entities/cart-item.entity.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { CouponsModule } from '../coupons/coupons.module.js';
import { Payment } from '../payments/payment.entity.js';
import { PaymentsController } from '../payments/payments.controller.js';
import { PaymentsService } from '../payments/payments.service.js';
import { RazorpayService } from '../payments/razorpay.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { Vendor } from '../vendors/vendor.entity.js';
import { CheckoutService } from './checkout.service.js';
import { OrderItem } from './entities/order-item.entity.js';
import { OrderStatusHistory } from './entities/order-status-history.entity.js';
import { Order } from './entities/order.entity.js';
import { VendorOrder } from './entities/vendor-order.entity.js';
import { OrderNotifier } from './order-notifier.service.js';
import {
  AdminOrdersController,
  CheckoutController,
  OrdersController,
  VendorOrdersController,
} from './orders.controller.js';
import { OrdersService } from './orders.service.js';
import { RouteService } from '../payments/route.service.js';
import { AdminRouteController, VendorRouteController } from '../payments/route.controller.js';
import { ReturnRequest } from './returns/return-request.entity.js';
import {
  AdminReturnsController,
  CustomerReturnsController,
  VendorReturnsController,
} from './returns/returns.controller.js';
import { ReturnsService } from './returns/returns.service.js';
import {
  AdminInvoicesController,
  CustomerInvoicesController,
  VendorInvoicesController,
} from './invoices/invoices.controller.js';
import { InvoicesService } from './invoices/invoices.service.js';
import { TaxDocument } from './invoices/tax-document.entity.js';

/** Checkout, orders and payments: one bounded context, since each needs the others. */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Order,
      VendorOrder,
      OrderItem,
      OrderStatusHistory,
      Payment,
      CartItem,
      Vendor,
      ReturnRequest,
      TaxDocument,
    ]),
    CatalogModule,
    CouponsModule,
    AddressesModule,
  ],
  controllers: [
    ItemCancellationController,
    CheckoutController,
    OrdersController,
    VendorOrdersController,
    AdminOrdersController,
    PaymentsController,
    CustomerReturnsController,
    VendorReturnsController,
    AdminReturnsController,
    CustomerInvoicesController,
    VendorInvoicesController,
    AdminInvoicesController,
    AdminRouteController,
    VendorRouteController,
  ],
  providers: [
    RouteService,
    CheckoutService,
    OrdersService,
    OrderNotifier,
    PaymentsService,
    RazorpayService,
    ReturnsService,
    InvoicesService,
    ApprovedVendorGuard,
  ],
  exports: [OrdersService, RouteService],
})
export class OrdersModule {}

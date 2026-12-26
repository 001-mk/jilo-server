import { Body, Controller, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { ApiExcludeEndpoint, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, Public, SkipCsrf } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { VerifyPaymentDto } from '../orders/dto/orders.dto.js';
import { PaymentsService } from './payments.service.js';

@ApiTags('payments')
@Controller('payments')
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('razorpay/verify')
  verify(@CurrentUser() user: AuthUser, @Body() dto: VerifyPaymentDto, @Req() req: Request) {
    return this.payments.verifyFromClient(user, dto, req);
  }

  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @Post('orders/:orderId/retry')
  retry(@CurrentUser() user: AuthUser, @Param('orderId', ParseUUIDPipe) orderId: string) {
    return this.payments.resumePayment(user, orderId);
  }

  /**
   * Razorpay → server. No cookie/CSRF; authenticity comes from the HMAC over the raw body.
   * Configure in Razorpay Dashboard → Webhooks with events payment.captured, payment.failed,
   * refund.processed and refund.failed.
   */
  @Public()
  @SkipCsrf()
  @SkipThrottle()
  @ApiExcludeEndpoint()
  @HttpCode(HttpStatus.OK)
  @Post('razorpay/webhook')
  webhook(@Req() req: Request) {
    return this.payments.handleWebhook(req.rawBody, req.get('x-razorpay-signature'), req.get('x-razorpay-event-id'));
  }
}

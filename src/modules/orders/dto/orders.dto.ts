import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { OrderStatus, PaymentMethod, PaymentStatus, VendorOrderStatus } from '../../../common/enums.js';
import { PaginationQueryDto } from '../../../common/utils/pagination.js';
import { trim } from '../../auth/dto/auth.dto.js';

const couponCode = () =>
  Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value));

export class CheckoutPreviewDto {
  @ApiPropertyOptional()
  @IsOptional()
  @couponCode()
  @Matches(/^[A-Z0-9_-]{3,40}$/)
  couponCode?: string;

  @ApiPropertyOptional({ description: 'Loyalty points to use (capped to what the order allows)' })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  redeemPoints?: number;
}

export class CheckoutDto extends CheckoutPreviewDto {
  @ApiProperty() @IsUUID() addressId: string;

  @ApiProperty({ enum: PaymentMethod }) @IsEnum(PaymentMethod) paymentMethod: PaymentMethod;

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) notes?: string;
}

export class VerifyPaymentDto {
  @ApiProperty() @Matches(/^order_[A-Za-z0-9]{8,40}$/) razorpayOrderId: string;
  @ApiProperty() @Matches(/^pay_[A-Za-z0-9]{8,40}$/) razorpayPaymentId: string;
  @ApiProperty() @Matches(/^[a-f0-9]{64}$/) razorpaySignature: string;
}

export class OrderQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: OrderStatus }) @IsOptional() @IsEnum(OrderStatus) status?: OrderStatus;
  @ApiPropertyOptional({ enum: PaymentStatus }) @IsOptional() @IsEnum(PaymentStatus) paymentStatus?: PaymentStatus;
}

export const ADMIN_ORDER_SORTS = ['newest', 'oldest', 'total_desc', 'total_asc'] as const;
export const ORDER_ATTENTION = ['stale', 'refund_failed', 'risk', 'held'] as const;

export class AdminOrderQueryDto extends OrderQueryDto {
  @ApiPropertyOptional({ description: 'Only orders placed by this customer' }) @IsOptional() @IsUUID() userId?: string;
  @ApiPropertyOptional({ description: 'Only orders that include this store' })
  @IsOptional()
  @IsUUID()
  vendorId?: string;

  @ApiPropertyOptional({ enum: PaymentMethod }) @IsOptional() @IsEnum(PaymentMethod) paymentMethod?: PaymentMethod;
  @ApiPropertyOptional({ description: 'Placed on or after (ISO date)' }) @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional({ description: 'Placed before (ISO date)' }) @IsOptional() @IsDateString() to?: string;

  @ApiPropertyOptional({ enum: ADMIN_ORDER_SORTS, default: 'newest' })
  @IsOptional()
  @IsIn(ADMIN_ORDER_SORTS)
  sort?: (typeof ADMIN_ORDER_SORTS)[number];

  @ApiPropertyOptional({
    enum: ORDER_ATTENTION,
    description: 'stale = a seller has not shipped within 48h; refund_failed = a refund needs retrying',
  })
  @IsOptional()
  @IsIn(ORDER_ATTENTION)
  attention?: (typeof ORDER_ATTENTION)[number];
}

export class VendorOrderQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: VendorOrderStatus }) @IsOptional() @IsEnum(VendorOrderStatus) status?: VendorOrderStatus;
}

const SETTABLE = [
  VendorOrderStatus.CONFIRMED,
  VendorOrderStatus.PROCESSING,
  VendorOrderStatus.SHIPPED,
  VendorOrderStatus.OUT_FOR_DELIVERY,
  VendorOrderStatus.DELIVERED,
  VendorOrderStatus.CANCELLED,
  VendorOrderStatus.RETURNED,
] as const;

export class UpdateVendorOrderStatusDto {
  @ApiProperty({ enum: SETTABLE }) @IsIn(SETTABLE) status: (typeof SETTABLE)[number];
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(80) carrier?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(100) trackingNumber?: string;
  @ApiPropertyOptional({ description: "Local delivery: the customer's 6-digit code" })
  @IsOptional()
  @Matches(/^\d{6}$/, { message: 'The delivery code has 6 digits' })
  deliveryOtp?: string;
}

export class CancelOrderDto {
  @ApiPropertyOptional({ description: 'Cancel only this vendor part; omit to cancel everything still cancellable' })
  @IsOptional()
  @IsUUID()
  vendorOrderId?: string;

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) reason?: string;
}

export class RiskReviewDto {
  @ApiProperty({ enum: ['approve', 'cancel'] }) @IsIn(['approve', 'cancel']) decision: 'approve' | 'cancel';
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
}

export class ChangeOrderAddressDto {
  @ApiProperty({ description: 'One of your saved addresses' }) @IsUUID() addressId: string;
}

import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { PaginationQueryDto } from '../../../common/utils/pagination.js';
import { trim } from '../../auth/dto/auth.dto.js';
import {
  CONDITIONS,
  RESOLUTIONS,
  RESPONSIBILITIES,
  type ItemCondition,
  type Resolution,
  type Responsibility,
} from '../../../common/returns-policy.js';
import { ReturnReason, ReturnStatus } from './return-request.entity.js';

export class ReturnItemDto {
  @ApiProperty() @IsUUID() orderItemId: string;
  @ApiProperty() @IsInt() @Min(1) quantity: number;
}

export class CreateReturnDto {
  @ApiProperty({ description: "The seller's package (vendor order) the items came in" })
  @IsUUID()
  vendorOrderId: string;

  @ApiProperty({ type: [ReturnItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => ReturnItemDto)
  items: ReturnItemDto[];

  @ApiProperty({ enum: ReturnReason }) @IsEnum(ReturnReason) reason: ReturnReason;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(1000) comment?: string;

  @ApiPropertyOptional({ type: [String], description: 'URLs from POST /uploads/images/returns' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(6)
  @IsUrl({ protocols: ['https'], require_protocol: true }, { each: true })
  images?: string[];

  @ApiPropertyOptional({ enum: RESOLUTIONS, description: 'Money back (default) or the same item again' })
  @IsOptional()
  @IsIn(RESOLUTIONS)
  resolution?: Resolution;
}

export const RETURN_ACTIONS = ['approve', 'reject', 'receive'] as const;
export type ReturnAction = (typeof RETURN_ACTIONS)[number];

export class DecideReturnDto {
  @ApiProperty({ enum: RETURN_ACTIONS }) @IsIn(RETURN_ACTIONS) action: ReturnAction;
  @ApiPropertyOptional({ description: 'Required when rejecting' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(500)
  note?: string;
  @ApiPropertyOptional({ description: 'On receive: put the items back into sellable stock' })
  @IsOptional()
  @IsBoolean()
  restock?: boolean;

  @ApiPropertyOptional({
    enum: CONDITIONS,
    description: 'On receive: inspection result. Only "good" goes back on sale.',
  })
  @IsOptional()
  @IsIn(CONDITIONS)
  condition?: ItemCondition;

  @ApiPropertyOptional({ description: 'On approve: whether the item must be picked up' })
  @IsOptional()
  @IsBoolean()
  pickupRequired?: boolean;

  @ApiPropertyOptional({ enum: RESPONSIBILITIES, description: 'Admin only: who is responsible' })
  @IsOptional()
  @IsIn(RESPONSIBILITIES)
  responsibility?: Responsibility;

  @ApiPropertyOptional({ description: 'Admin only: charge to the seller (paise)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(100_000_00)
  vendorPenalty?: number;

  @ApiPropertyOptional({
    description: 'Admin only: return fee kept from the customer refund (paise), only for change-of-mind returns',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  customerDeduction?: number;
}

export class ReturnResponsibilityDto {
  @ApiProperty({ enum: RESPONSIBILITIES }) @IsIn(RESPONSIBILITIES) responsibility: Responsibility;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(100_000_00) vendorPenalty?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) customerDeduction?: number;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
}

export const PICKUP_STATUSES = ['pending', 'scheduled', 'picked_up', 'delivered', 'failed', 'not_required'] as const;
export class ReturnPickupDto {
  @ApiProperty({ enum: PICKUP_STATUSES }) @IsIn(PICKUP_STATUSES) pickupStatus: (typeof PICKUP_STATUSES)[number];
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(60) pickupCarrier?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(60) pickupAwb?: string;
}

export const CLAIM_STATUSES = ['open', 'submitted', 'approved', 'rejected', 'settled'] as const;
export class CourierClaimDto {
  @ApiProperty({ enum: CLAIM_STATUSES }) @IsIn(CLAIM_STATUSES) status: (typeof CLAIM_STATUSES)[number];
  @ApiPropertyOptional({ description: 'Paise recovered from the courier' })
  @IsOptional()
  @IsInt()
  @Min(0)
  amountRecovered?: number;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(60) carrier?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(60) awb?: string;
}

export class ReturnReportQueryDto {
  @ApiPropertyOptional({ description: 'ISO date, default 30 days ago' }) @IsOptional() @IsDateString() from?: string;
  @ApiPropertyOptional({ description: 'ISO date (exclusive), default now' }) @IsOptional() @IsDateString() to?: string;
}

export class AdjustmentQueryDto {
  @ApiPropertyOptional({ enum: CONDITIONS }) @IsOptional() @IsIn(CONDITIONS) condition?: ItemCondition;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}

export class EscalateReturnDto {
  @ApiProperty() @trim() @IsString() @Length(5, 500) note: string;
}

export class MarkReturnRefundedDto {
  @ApiProperty({ description: 'Bank / UPI transaction reference of the manual refund' })
  @trim()
  @IsString()
  @Length(3, 120)
  reference: string;
}

export class ReturnQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ReturnStatus }) @IsOptional() @IsEnum(ReturnStatus) status?: ReturnStatus;
  @ApiPropertyOptional() @IsOptional() @IsIn(['true', 'false']) escalated?: 'true' | 'false';
}

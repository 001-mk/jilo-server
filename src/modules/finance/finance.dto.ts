import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsDate,
  IsEnum,
  IsInt,
  Max,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
  Min,
  NotEquals,
} from 'class-validator';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { trim } from '../auth/dto/auth.dto.js';
import { LedgerEntryType } from './ledger-entry.entity.js';
import { PayoutState } from './payout.entity.js';

export class RequestPayoutDto {
  @ApiPropertyOptional({ description: 'Minor units. Omit to withdraw the whole available balance.' })
  @IsOptional()
  @IsInt()
  @Min(1)
  amount?: number;

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) note?: string;
}

export class AdminCreatePayoutDto extends RequestPayoutDto {
  @ApiProperty() @IsUUID() vendorId: string;
}

export class MarkPayoutPaidDto {
  @ApiProperty({ description: 'Bank transfer UTR / reference' }) @trim() @IsString() @Length(3, 100) reference: string;
}

export class AdjustmentDto {
  @ApiProperty() @IsUUID() vendorId: string;

  @ApiProperty({ description: 'Minor units. Positive = credit the vendor, negative = debit.' })
  @IsInt()
  @NotEquals(0)
  amount: number;

  @ApiProperty({ description: 'Why (shown to the vendor in their ledger)' })
  @trim()
  @IsString()
  @Length(5, 300)
  note: string;
}

export class LedgerQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: LedgerEntryType }) @IsOptional() @IsEnum(LedgerEntryType) type?: LedgerEntryType;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}

export class PayoutQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: PayoutState }) @IsOptional() @IsEnum(PayoutState) status?: PayoutState;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
}

export class TrendQueryDto {
  @ApiPropertyOptional({ default: 30, minimum: 7, maximum: 365 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(7)
  @Max(365)
  days = 30;
}

export class BalanceQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Only stores with money available to pay out' })
  @IsOptional()
  @IsIn(['true', 'false'])
  payable?: 'true' | 'false';
}

export class PeriodQueryDto {
  @ApiProperty({ example: '2026-10-01' }) @Type(() => Date) @IsDate() from: Date;
  @ApiProperty({ example: '2026-11-01' }) @Type(() => Date) @IsDate() to: Date;
}

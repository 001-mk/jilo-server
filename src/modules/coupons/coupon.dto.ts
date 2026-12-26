import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsDateString,
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { CouponType } from '../../common/enums.js';

export class CreateCouponDto {
  @ApiProperty({ example: 'WELCOME10' })
  @Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim().toUpperCase() : value))
  @Matches(/^[A-Z0-9_-]{3,40}$/, { message: 'code must be 3-40 letters, digits, - or _' })
  code: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(255) description?: string;

  @ApiProperty({ enum: CouponType }) @IsEnum(CouponType) type: CouponType;

  @ApiProperty({ description: 'Percent (1-100) or fixed amount in minor units' })
  @IsInt()
  @Min(1)
  @Max(100_000_000_00)
  value: number;

  @ApiPropertyOptional({ description: 'Minor units' }) @IsOptional() @IsInt() @Min(0) minOrderAmount?: number;
  @ApiPropertyOptional({ description: 'Minor units' }) @IsOptional() @IsInt() @Min(1) maxDiscountAmount?: number;
  @ApiPropertyOptional() @IsOptional() @IsDateString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() endsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) usageLimit?: number;
  @ApiPropertyOptional({ default: 1 }) @IsOptional() @IsInt() @Min(1) perUserLimit?: number;
  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional({ default: false, description: 'Show this code to shoppers on product pages' })
  @IsOptional()
  @IsBoolean()
  isPublic?: boolean;
}

export class UpdateCouponDto extends PartialType(CreateCouponDto) {}

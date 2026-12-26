import { ApiProperty, ApiPropertyOptional, OmitType, PartialType } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsEnum,
  IsIn,
  IsISO31661Alpha2,
  IsNumber,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { VendorStatus } from '../../common/enums.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { PHONE_REGEX, trim } from '../auth/dto/auth.dto.js';

export class VendorAddressDto {
  @ApiProperty() @trim() @IsString() @Length(1, 200) line1: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(200) line2?: string;
  @ApiProperty() @trim() @IsString() @Length(1, 100) city: string;
  @ApiProperty() @trim() @IsString() @Length(1, 100) state: string;
  @ApiProperty() @trim() @Matches(/^[A-Za-z0-9 -]{3,12}$/) postalCode: string;
  @ApiProperty({ example: 'IN' }) @IsISO31661Alpha2() country: string;
}

export class ApplyVendorDto {
  @ApiProperty()
  @trim()
  @IsString()
  @Length(3, 120)
  storeName: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(5000)
  description?: string;

  @ApiProperty()
  @trim()
  @IsEmail()
  @MaxLength(254)
  contactEmail: string;

  @ApiProperty()
  @trim()
  @Matches(PHONE_REGEX)
  contactPhone: string;

  @ApiProperty({ type: VendorAddressDto })
  @ValidateNested()
  @Type(() => VendorAddressDto)
  address: VendorAddressDto;

  @ApiPropertyOptional({ example: '22AAAAA0000A1Z5' })
  @IsOptional()
  @trim()
  @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, { message: 'gstin is not a valid GSTIN' })
  gstin?: string;

  @ApiPropertyOptional({ example: 'ABCDE1234F' })
  @IsOptional()
  @trim()
  @Matches(/^[A-Z]{5}[0-9]{4}[A-Z]$/, { message: 'pan is not a valid PAN' })
  pan?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  logoUrl?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  bannerUrl?: string;
}

export class UpdateVendorDto extends PartialType(OmitType(ApplyVendorDto, ['pan', 'gstin'] as const)) {}

export class HolidayDto {
  @ApiPropertyOptional({ description: 'ISO date-time the store reopens; null ends holiday mode now', nullable: true })
  @IsOptional()
  @IsDateString()
  until?: string | null;

  @ApiPropertyOptional({ description: 'Shown to shoppers, e.g. "Back after Diwali!"' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(200)
  message?: string;
}

export class LocalDeliveryDto {
  @ApiProperty() @IsBoolean() enabled: boolean;

  @ApiProperty({ type: [String], description: '6-digit Indian pincodes' })
  @IsArray()
  @ArrayMaxSize(300)
  @Matches(/^[1-9]\d{5}$/, { each: true, message: 'Each pincode must be 6 digits' })
  pincodes: string[];
}

export class BankAccountDto {
  @ApiProperty() @trim() @IsString() @Length(2, 120) accountHolderName: string;
  @ApiProperty()
  @trim()
  @Matches(/^[0-9]{9,18}$/, { message: 'accountNumber must be 9-18 digits' })
  accountNumber: string;
  @ApiProperty() @trim() @Matches(/^[A-Z]{4}0[A-Z0-9]{6}$/, { message: 'ifsc is not a valid IFSC' }) ifsc: string;
  @ApiProperty() @trim() @IsString() @Length(2, 120) bankName: string;
}

export const VENDOR_SORTS = ['newest', 'oldest', 'name', 'commission'] as const;

export class AdminVendorQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: VendorStatus })
  @IsOptional()
  @IsEnum(VendorStatus)
  status?: VendorStatus;

  @ApiPropertyOptional({ enum: VENDOR_SORTS, default: 'newest' })
  @IsOptional()
  @IsIn(VENDOR_SORTS)
  sort?: (typeof VENDOR_SORTS)[number];
}

export class VendorDecisionDto {
  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class CommissionDto {
  @ApiProperty({ minimum: 0, maximum: 100 })
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  commissionRate: number;
}

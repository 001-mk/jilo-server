import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { IsBoolean, IsISO31661Alpha2, IsOptional, IsString, Length, Matches, MaxLength } from 'class-validator';
import { PHONE_REGEX, trim } from '../auth/dto/auth.dto.js';

export class CreateAddressDto {
  @ApiPropertyOptional({ default: 'home' })
  @IsOptional()
  @trim()
  @IsString()
  @Length(1, 30)
  label?: string;

  @ApiProperty()
  @trim()
  @IsString()
  @Length(1, 120)
  fullName: string;

  @ApiProperty()
  @trim()
  @Matches(PHONE_REGEX)
  phone: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @Matches(PHONE_REGEX)
  alternatePhone?: string;

  @ApiProperty()
  @trim()
  @IsString()
  @Length(1, 200)
  line1: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(200)
  line2?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(120)
  landmark?: string;

  @ApiProperty()
  @trim()
  @IsString()
  @Length(1, 100)
  city: string;

  @ApiProperty()
  @trim()
  @IsString()
  @Length(1, 100)
  state: string;

  @ApiProperty()
  @trim()
  @Matches(/^[A-Za-z0-9 -]{3,12}$/)
  postalCode: string;

  @ApiPropertyOptional({ default: 'IN' })
  @IsOptional()
  @IsISO31661Alpha2()
  country?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;
}

export class UpdateAddressDto extends PartialType(CreateAddressDto) {}

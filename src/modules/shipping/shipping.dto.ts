import { ApiPropertyOptional, ApiProperty } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';

export class CreateShipmentDto {
  @ApiPropertyOptional({ description: 'Packed weight in grams; defaults to the sum of variant weights' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  weightGrams?: number;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(300) lengthCm?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(300) breadthCm?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(300) heightCm?: number;
}

export class ServiceabilityQueryDto {
  @ApiProperty() @IsUUID() vendorId: string;

  @ApiPropertyOptional({ enum: ['standard', 'local'], description: "local = check the seller's own delivery pincodes" })
  @IsOptional()
  @IsIn(['standard', 'local'])
  delivery?: 'standard' | 'local';

  @ApiProperty({ example: '560001' })
  @Matches(/^[1-9][0-9]{5}$/, { message: 'pincode must be a 6-digit Indian PIN' })
  pincode: string;

  @ApiPropertyOptional({ default: 500 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100_000)
  weightGrams?: number;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => value === 'true' || value === true)
  @IsBoolean()
  cod?: boolean;
}

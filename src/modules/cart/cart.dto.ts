import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsUUID, Max, Min, ValidateNested } from 'class-validator';
import { CustomizationDto } from '../../common/customization.js';

export const MAX_LINE_QUANTITY = 100;

export class AddCartItemDto {
  @ApiProperty({ description: 'Id of the product variant (from product.variants[].id)' })
  @IsUUID()
  variantId: string;

  @ApiProperty({ minimum: 1, maximum: MAX_LINE_QUANTITY })
  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity: number;

  @ApiPropertyOptional({
    type: CustomizationDto,
    description: "For customizable products: replaces the line's details",
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => CustomizationDto)
  customization?: CustomizationDto;
}

export class UpdateCartItemDto {
  @ApiProperty({ minimum: 1, maximum: MAX_LINE_QUANTITY })
  @IsInt()
  @Min(1)
  @Max(MAX_LINE_QUANTITY)
  quantity: number;
}

export class WishlistDto {
  @ApiProperty() @IsUUID() productId: string;
}

export class UpdateCartCustomizationDto {
  @ApiProperty({ type: CustomizationDto })
  @ValidateNested()
  @Type(() => CustomizationDto)
  customization: CustomizationDto;
}

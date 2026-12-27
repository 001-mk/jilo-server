import { DEPARTMENT_FILTERS } from '../departments.js';
import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { ProductStatus } from '../../../common/enums.js';
import { RETURN_REASONS } from '../../../common/returns-policy.js';
import { PaginationQueryDto } from '../../../common/utils/pagination.js';
import { trim } from '../../auth/dto/auth.dto.js';

const MAX_PRICE = 100_000_000_00; // 10 crore rupees in paise
const queryBool = () =>
  Transform(({ value }: { value: unknown }) =>
    value === 'true' || value === true ? true : value === 'false' || value === false ? false : value,
  );

// ---------- categories ----------

export class CreateCategoryDto {
  @ApiProperty() @trim() @IsString() @Length(1, 80) name: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() parentId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  imageUrl?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(10_000) position?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional({
    description: 'Days after delivery a return may be requested; null inherits, 0 = not returnable',
    nullable: true,
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(90)
  returnWindowDays?: number | null;
  @ApiPropertyOptional({ description: 'Return window in hours; overrides days. null inherits', nullable: true })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(2160)
  returnWindowHours?: number | null;
  @ApiPropertyOptional({ type: [String], nullable: true, description: 'Allowed return reasons; null = all' })
  @IsOptional()
  @IsArray()
  @IsIn(RETURN_REASONS, { each: true })
  returnReasons?: string[] | null;
  @ApiPropertyOptional({ nullable: true }) @IsOptional() @IsBoolean() allowReplacement?: boolean | null;
}

export class UpdateCategoryDto extends PartialType(CreateCategoryDto) {}

// ---------- products ----------

export class ProductVariantDto {
  @ApiProperty({ example: 'MANGO-PICKLE-500G' })
  @trim()
  @Matches(/^[A-Za-z0-9._-]{1,64}$/, { message: 'sku may contain letters, digits, dot, dash and underscore (max 64)' })
  sku: string;

  @ApiProperty({ example: '500 g' }) @trim() @IsString() @Length(1, 120) title: string;

  @ApiPropertyOptional({ example: { weight: '500 g' }, description: 'Up to 10 string attributes' })
  @IsOptional()
  @IsObject()
  attributes?: Record<string, string>;

  @ApiProperty({ description: 'Price in minor units (paise)' })
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  price: number;

  @ApiPropertyOptional({ description: 'Original price in minor units (paise)' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  compareAtPrice?: number;

  @ApiProperty() @IsInt() @Min(0) @Max(1_000_000) stock: number;

  @ApiPropertyOptional({ default: true }) @IsOptional() @IsBoolean() isActive?: boolean;

  @ApiPropertyOptional({ description: "Image shown when this variant is picked (one of the product's images)" })
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  imageUrl?: string;

  @ApiPropertyOptional({ description: 'Packed weight in grams (for courier rates)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100_000)
  weightGrams?: number;

  @ApiPropertyOptional({
    description: 'GTIN / EAN / UPC barcode (8, 12, 13 or 14 digits). Leave empty for products without one.',
  })
  @IsOptional()
  @Matches(/^(\d{8}|\d{12,14})$/, { message: 'Barcode must be 8, 12, 13 or 14 digits' })
  barcode?: string;

  @ApiPropertyOptional({ description: 'Batch / lot number (food, cosmetics, medicines)' })
  @IsOptional()
  @IsString()
  @MaxLength(40)
  batchNumber?: string;

  @ApiPropertyOptional({
    description: 'Best-before / expiry date (YYYY-MM-DD). Past it, the variant is taken off sale.',
  })
  @IsOptional()
  @IsDateString()
  expiresOn?: string;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(300) lengthCm?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(300) breadthCm?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(1) @Max(300) heightCm?: number;
}

export class ProductImageDto {
  @ApiProperty({ description: 'URL returned by POST /uploads/images/products' })
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  url: string;

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(200) alt?: string;
}

export class CreateProductDto {
  @ApiProperty() @trim() @IsString() @Length(2, 200) name: string;
  @ApiProperty() @trim() @IsString() @Length(10, 10_000) description: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) shortDescription?: string;
  @ApiPropertyOptional({
    description: 'Required to submit. A draft may leave it empty while a category request is pending.',
  })
  @IsOptional()
  @IsUUID()
  categoryId?: string;

  @ApiPropertyOptional({ description: 'Master brand id (GET /vendor/catalog/brands)' })
  @IsOptional()
  @IsUUID()
  brandId?: string;

  @ApiPropertyOptional({
    enum: ['own', 'generic'],
    description: 'own = your store name as brand; generic = Unbranded / Generic',
  })
  @IsOptional()
  @IsIn(['own', 'generic'])
  brandMode?: 'own' | 'generic';

  @ApiPropertyOptional({ type: [String], description: 'Pending catalog requests this draft waits for' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsUUID('all', { each: true })
  catalogRequestIds?: string[];

  @ApiPropertyOptional({ description: 'Category attributes (product level), e.g. {"warranty": "1 year"}' })
  @IsOptional()
  @IsObject()
  specs?: Record<string, string>;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Length(1, 30, { each: true })
  tags?: string[];

  @ApiPropertyOptional({
    description:
      'Deprecated: brand name (spreadsheets). Matched to the master brand list; unknown names create a brand request.',
  })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(80)
  brand?: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Other products from the same store to show as "Goes well with"',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(12)
  @IsUUID('all', { each: true })
  linkedProductIds?: string[];

  @ApiPropertyOptional({ type: [ProductImageDto] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => ProductImageDto)
  images?: ProductImageDto[];

  @ApiProperty({ type: [ProductVariantDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ProductVariantDto)
  variants: ProductVariantDto[];

  @ApiPropertyOptional({ description: 'HSN code printed on the GST invoice (4, 6 or 8 digits)' })
  @IsOptional()
  @Matches(/^(\d{4}|\d{6}|\d{8})$/, { message: 'HSN code must be 4, 6 or 8 digits' })
  hsnCode?: string;

  @ApiPropertyOptional({
    enum: ['standard', 'local'],
    description: "local = delivered only within the seller's local pincodes",
  })
  @IsOptional()
  @IsIn(['standard', 'local'])
  deliveryType?: 'standard' | 'local';

  @ApiPropertyOptional({ description: 'Made to order: buyers add details and reference files when buying' })
  @IsOptional()
  @IsBoolean()
  isCustomizable?: boolean;

  @ApiPropertyOptional({ description: 'Buyers must fill in customization details before adding to cart' })
  @IsOptional()
  @IsBoolean()
  customizationRequired?: boolean;

  @ApiPropertyOptional({ description: 'Instructions shown above the customization form', maxLength: 500 })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(500)
  customizationHint?: string;

  @ApiPropertyOptional({ description: 'GST percentage', default: 0 })
  @IsOptional()
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  taxRate?: number;

  @ApiPropertyOptional({
    description: 'Send for admin review (or publish, if review is off) instead of saving as draft',
  })
  @IsOptional()
  @IsBoolean()
  submit?: boolean;
}

export class UpdateProductDto extends PartialType(CreateProductDto) {}

export class StockUpdateItemDto {
  @ApiProperty() @trim() @Matches(/^[A-Za-z0-9._-]{1,64}$/) sku: string;
  @ApiProperty() @IsInt() @Min(0) @Max(1_000_000) stock: number;
}

export class UpdateStockDto {
  @ApiProperty({ type: [StockUpdateItemDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => StockUpdateItemDto)
  items: StockUpdateItemDto[];
}

export const PRODUCT_SORTS = [
  'newest',
  'price_asc',
  'price_desc',
  'popular',
  'rating',
  'relevance',
  'discount',
] as const;

export class ProductQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: DEPARTMENT_FILTERS }) @IsOptional() @IsIn(DEPARTMENT_FILTERS) department?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) minPrice?: number;
  @ApiPropertyOptional() @IsOptional() @Type(() => Number) @IsInt() @Min(0) maxPrice?: number;
  @ApiPropertyOptional({ enum: PRODUCT_SORTS })
  @IsOptional()
  @IsIn(PRODUCT_SORTS)
  sort?: (typeof PRODUCT_SORTS)[number];
  @ApiPropertyOptional() @IsOptional() @queryBool() @IsBoolean() featured?: boolean;
  @ApiPropertyOptional() @IsOptional() @queryBool() @IsBoolean() newArrival?: boolean;
  @ApiPropertyOptional() @IsOptional() @queryBool() @IsBoolean() popular?: boolean;
  @ApiPropertyOptional() @IsOptional() @queryBool() @IsBoolean() inStock?: boolean;
  @ApiPropertyOptional({ description: 'Admin-curated best deals' })
  @IsOptional()
  @queryBool()
  @IsBoolean()
  bestDeal?: boolean;
  @ApiPropertyOptional({ description: 'Has at least one discounted variant' })
  @IsOptional()
  @queryBool()
  @IsBoolean()
  onSale?: boolean;
  @ApiPropertyOptional({ description: 'Listed in the last N days (New arrivals)', minimum: 1, maximum: 365 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(365)
  newWithinDays?: number;
  @ApiPropertyOptional({ description: 'Exact brand name (case-insensitive)' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(80)
  brand?: string;
  @ApiPropertyOptional({ description: "Comma-separated product ids (e.g. a guest's recently viewed list), max 24" })
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string'
      ? value
          .split(',')
          .map((v) => v.trim())
          .filter(Boolean)
      : value,
  )
  @IsArray()
  @ArrayMaxSize(24)
  @IsUUID('all', { each: true })
  ids?: string[];
}

export const MANAGE_PRODUCT_SORTS = [
  'updated',
  'waiting',
  'newest',
  'name',
  'price_asc',
  'price_desc',
  'best_selling',
  'rating',
] as const;
export const STOCK_FILTERS = ['out', 'low'] as const;
export const PRODUCT_FLAGS = ['featured', 'new_arrival', 'popular', 'best_deal'] as const;

export class ManageProductQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: DEPARTMENT_FILTERS }) @IsOptional() @IsIn(DEPARTMENT_FILTERS) department?: string;
  @ApiPropertyOptional({ enum: ProductStatus }) @IsOptional() @IsEnum(ProductStatus) status?: ProductStatus;
  @ApiPropertyOptional() @IsOptional() @IsUUID() vendorId?: string;
  @ApiPropertyOptional({ description: 'Includes sub-categories' }) @IsOptional() @IsUUID() categoryId?: string;
  @ApiPropertyOptional({ enum: STOCK_FILTERS, description: 'out = nothing buyable, low = a variant at 5 or fewer' })
  @IsOptional()
  @IsIn(STOCK_FILTERS)
  stock?: (typeof STOCK_FILTERS)[number];
  @ApiPropertyOptional({ enum: PRODUCT_FLAGS })
  @IsOptional()
  @IsIn(PRODUCT_FLAGS)
  flag?: (typeof PRODUCT_FLAGS)[number];
  @ApiPropertyOptional({ enum: MANAGE_PRODUCT_SORTS, default: 'updated' })
  @IsOptional()
  @IsIn(MANAGE_PRODUCT_SORTS)
  sort?: (typeof MANAGE_PRODUCT_SORTS)[number];
}

export class RejectDto {
  @ApiProperty() @trim() @IsString() @Length(3, 500) reason: string;
}

export class ProductFlagsDto {
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isFeatured?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isNewArrival?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isPopular?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isBestDeal?: boolean;
}

export class BulkPriceStockRowDto {
  @ApiProperty() @trim() @Matches(/^[A-Za-z0-9._-]{1,64}$/) sku: string;
  @ApiPropertyOptional({ description: 'Minor units' }) @IsOptional() @IsInt() @Min(0) @Max(MAX_PRICE) price?: number;
  @ApiPropertyOptional({ description: 'Minor units; 0 clears it' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(MAX_PRICE)
  compareAtPrice?: number;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1_000_000) stock?: number;
}

export class BulkPriceStockDto {
  @ApiProperty({ type: [BulkPriceStockRowDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(2000)
  @ValidateNested({ each: true })
  @Type(() => BulkPriceStockRowDto)
  rows: BulkPriceStockRowDto[];
}

export class BulkCreateProductsDto {
  @ApiProperty({ type: [CreateProductDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CreateProductDto)
  products: CreateProductDto[];
}

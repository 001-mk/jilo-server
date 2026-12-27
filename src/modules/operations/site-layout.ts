import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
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
import { trim } from '../auth/dto/auth.dto.js';

/**
 * Storefront layout the marketplace team edits in the admin panel (stored in site_settings):
 * homepage banner sections, header navigation, footer and the New arrivals / Best sellers pages.
 */

/** A site path (/explore?featured=1) or an https URL. */
const LINK = /^(https:\/\/[^\s]+|\/[A-Za-z0-9\-._~/?#[\]@!$&'()*+,;=%]*)$/;
const link = () => Matches(LINK, { message: 'Use a path on this site (e.g. /explore) or an https:// link' });

// ---------- homepage banner sections ----------

export const BANNER_LAYOUTS = ['carousel', 'grid', 'scroll', 'stack', 'list', 'mosaic'] as const;
export const BANNER_SHAPES = ['wide', 'landscape', 'square', 'portrait'] as const;
/** Where on the homepage a section appears (in this order). */
export const HOME_SLOTS = [
  'hero',
  'after_categories',
  'after_promises',
  'after_featured',
  'after_deals',
  'after_new',
  'after_bestsellers',
  'bottom',
] as const;

export class BannerSectionDto {
  /** Banners join a section through their placement: `home-<id>`. */
  @ApiProperty({ description: 'Short id; banners use placement "home-<id>"' })
  @Matches(/^[a-z0-9]{4,20}$/)
  id: string;

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(80) title?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(160) subtitle?: string;

  @ApiProperty({
    enum: BANNER_LAYOUTS,
    description: 'carousel slider, grid, horizontal scroll, vertical stack, list, or 1 big + small (mosaic)',
  })
  @IsIn(BANNER_LAYOUTS)
  layout: (typeof BANNER_LAYOUTS)[number];

  @ApiProperty({ minimum: 1, maximum: 6, description: 'Banners side by side on a desktop screen' })
  @IsInt()
  @Min(1)
  @Max(6)
  columns: number;

  @ApiProperty({ enum: BANNER_SHAPES }) @IsIn(BANNER_SHAPES) shape: (typeof BANNER_SHAPES)[number];
  @ApiProperty({ enum: HOME_SLOTS }) @IsIn(HOME_SLOTS) slot: (typeof HOME_SLOTS)[number];
  @ApiProperty({ description: "Show each banner's title, subtitle and button on the image" })
  @IsBoolean()
  showText: boolean;
  @ApiProperty() @IsBoolean() isActive: boolean;
}

export class HomepageSettingsDto {
  @ApiProperty({ type: [BannerSectionDto] })
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => BannerSectionDto)
  sections: BannerSectionDto[];
}

// ---------- header navigation ----------

export const NAV_ICONS = [
  'home',
  'zap',
  'trending',
  'star',
  'book',
  'tag',
  'gift',
  'heart',
  'percent',
  'grid',
  'store',
  'none',
] as const;

export class NavLinkDto {
  @ApiProperty() @trim() @IsString() @Length(1, 30) label: string;
  @ApiProperty() @link() @MaxLength(300) href: string;
  @ApiPropertyOptional({ enum: NAV_ICONS }) @IsOptional() @IsIn(NAV_ICONS) icon?: (typeof NAV_ICONS)[number];
  @ApiPropertyOptional({ description: 'Shown as a coloured pill (e.g. a sale)' })
  @IsOptional()
  @IsBoolean()
  highlight?: boolean;
}

export class NavigationSettingsDto {
  @ApiProperty({ type: [NavLinkDto] })
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => NavLinkDto)
  links: NavLinkDto[];

  @ApiProperty({ description: 'The "All categories" mega menu' }) @IsBoolean() showCategoryMenu: boolean;
  @ApiProperty({ description: 'A few top categories after the links (wide screens)' })
  @IsBoolean()
  showTopCategories: boolean;
  @ApiProperty({ description: '"Become a seller" link' }) @IsBoolean() showSellerLink: boolean;
}

// ---------- footer ----------

export class FooterLinkDto {
  @ApiProperty() @trim() @IsString() @Length(1, 40) label: string;
  @ApiProperty() @link() @MaxLength(300) href: string;
}

export class FooterColumnDto {
  @ApiProperty() @trim() @IsString() @Length(1, 30) title: string;

  @ApiProperty({ type: [FooterLinkDto] })
  @IsArray()
  @ArrayMaxSize(10)
  @ValidateNested({ each: true })
  @Type(() => FooterLinkDto)
  links: FooterLinkDto[];
}

export class FooterPromiseDto {
  @ApiProperty() @trim() @IsString() @Length(1, 40) title: string;
  @ApiProperty() @trim() @IsString() @MaxLength(80) text: string;
}

export class FooterSettingsDto {
  @ApiProperty({ type: [FooterColumnDto] })
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => FooterColumnDto)
  columns: FooterColumnDto[];

  @ApiPropertyOptional({ type: [FooterPromiseDto], description: 'The strip above the footer (up to 4)' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(4)
  @ValidateNested({ each: true })
  @Type(() => FooterPromiseDto)
  promises?: FooterPromiseDto[];

  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(300) about?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) bottomText?: string;
  @ApiProperty() @IsBoolean() showNewsletter: boolean;
  @ApiProperty() @IsBoolean() showSocial: boolean;
  @ApiProperty() @IsBoolean() showContact: boolean;
  @ApiProperty({ description: 'Add published information pages to the second column' }) @IsBoolean() showPages: boolean;
}

// ---------- New arrivals / Best sellers pages ----------

export const COLLECTION_THEMES = ['sunset', 'ocean', 'forest', 'berry', 'midnight', 'gold'] as const;

export class CollectionPageDto {
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(60) title?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(160) subtitle?: string;
  @ApiProperty({ enum: COLLECTION_THEMES }) @IsIn(COLLECTION_THEMES) theme: (typeof COLLECTION_THEMES)[number];
  @ApiPropertyOptional()
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  imageUrl?: string;
  @ApiPropertyOptional({ description: 'Show the top-3 spotlight above the list' })
  @IsOptional()
  @IsBoolean()
  spotlight?: boolean;
}

export class CategoryPageDto extends CollectionPageDto {
  @ApiProperty({ description: 'Category UUID, directory, or department key' })
  @IsString()
  @Matches(/^(directory|department:[a-z-]{1,60}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/)
  key: string;
}

export class CollectionsSettingsDto {
  @ApiPropertyOptional({ type: [CategoryPageDto] })
  @IsOptional()
  @IsArray()
  @ArrayUnique((page: CategoryPageDto) => page?.key)
  @ValidateNested({ each: true })
  @Type(() => CategoryPageDto)
  categoryPages?: CategoryPageDto[];


  @ApiProperty({ type: CollectionPageDto })
  @ValidateNested()
  @Type(() => CollectionPageDto)
  newArrivals: CollectionPageDto;
  @ApiProperty({ type: CollectionPageDto })
  @ValidateNested()
  @Type(() => CollectionPageDto)
  bestSellers: CollectionPageDto;
}

export const LAYOUT_DEFAULTS = {
  homepage: { sections: [] },
  // Empty: the storefront keeps its built-in header links and footer until the team customises them.
  navigation: { links: [], showCategoryMenu: true, showTopCategories: true, showSellerLink: true },
  footer: { columns: [], showNewsletter: true, showSocial: true, showContact: true, showPages: true },
  collections: {
    newArrivals: { theme: 'ocean', spotlight: true },
    bestSellers: { theme: 'sunset', spotlight: true },
  },
};

/** Section ids must be unique; banners reference them. */
export function assertUniqueSections(dto: HomepageSettingsDto): string | null {
  const ids = dto.sections.map((s) => s.id);
  return new Set(ids).size === ids.length ? null : 'Two sections have the same id';
}

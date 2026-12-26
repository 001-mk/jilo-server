import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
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
} from 'class-validator';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { PHONE_REGEX, trim } from '../auth/dto/auth.dto.js';
import { ENQUIRY_STATUSES, type EnquiryStatus } from './content.entities.js';

const httpsUrl = () => IsUrl({ protocols: ['https'], require_protocol: true });

export class CreateBlogDto {
  @ApiProperty() @trim() @IsString() @Length(3, 200) title: string;
  @ApiPropertyOptional() @IsOptional() @httpsUrl() @MaxLength(512) coverImageUrl?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(500) excerpt?: string;
  @ApiProperty({ description: 'HTML; unsafe tags/attributes are stripped' })
  @IsString()
  @Length(10, 100_000)
  content: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Length(1, 30, { each: true })
  tags?: string[];
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isPublished?: boolean;
}
export class UpdateBlogDto extends PartialType(CreateBlogDto) {}

export class CreateCommentDto {
  @ApiProperty() @trim() @IsString() @Length(2, 2000) comment: string;
}

export class CreateBannerDto {
  @ApiProperty() @trim() @IsString() @Length(1, 120) title: string;
  @ApiProperty() @httpsUrl() @MaxLength(512) imageUrl: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(200) subtitle?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(30) ctaLabel?: string;

  @ApiPropertyOptional({ description: 'https URL or a site path such as /products/abc' })
  @IsOptional()
  @Matches(/^(https:\/\/[^\s]+|\/[A-Za-z0-9\-._~/?#[\]@!$&'()*+,;=%]*)$/, {
    message: 'linkUrl must be https or a site path',
  })
  @MaxLength(512)
  linkUrl?: string;

  @ApiPropertyOptional() @IsOptional() @Matches(/^[a-z0-9_-]{1,40}$/) placement?: string;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1000) position?: number;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isActive?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsDateString() startsAt?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() endsAt?: string;
}
export class UpdateBannerDto extends PartialType(CreateBannerDto) {}

export class CreateEnquiryDto {
  @ApiProperty() @trim() @IsString() @Length(1, 100) name: string;
  @ApiProperty() @trim() @IsEmail() @MaxLength(254) email: string;
  @ApiPropertyOptional() @IsOptional() @trim() @Matches(PHONE_REGEX) phone?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(150) subject?: string;
  @ApiProperty() @trim() @IsString() @Length(5, 5000) message: string;
}

export class EnquiryStatusDto {
  @ApiProperty({ enum: ENQUIRY_STATUSES }) @IsIn(ENQUIRY_STATUSES) status: EnquiryStatus;
}

export class EnquiryQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ENQUIRY_STATUSES })
  @IsOptional()
  @IsIn(ENQUIRY_STATUSES)
  status?: EnquiryStatus;
}

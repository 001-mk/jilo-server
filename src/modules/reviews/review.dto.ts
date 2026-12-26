import { ApiProperty, ApiPropertyOptional, PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsEnum,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ModerationStatus } from '../../common/enums.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { trim } from '../auth/dto/auth.dto.js';

export class CreateReviewDto {
  @ApiProperty({ minimum: 1, maximum: 5 }) @IsInt() @Min(1) @Max(5) rating: number;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) title?: string;
  @ApiProperty() @trim() @IsString() @Length(3, 3000) comment: string;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsUrl({ protocols: ['https'], require_protocol: true }, { each: true })
  images?: string[];
}

export class UpdateReviewDto extends PartialType(CreateReviewDto) {}

export class ReplyDto {
  @ApiProperty({ description: 'Empty removes your reply' })
  @trim()
  @IsString()
  @ValidateIf((_, v) => v !== '')
  @Length(2, 2000)
  comment: string;
}

export class VendorReviewQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ minimum: 1, maximum: 5 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5)
  rating?: number;
  @ApiPropertyOptional({ enum: ['yes', 'no'], description: 'Only reviews you have (not) replied to' })
  @IsOptional()
  @IsIn(['yes', 'no'])
  replied?: 'yes' | 'no';
}

export class ModerateDto {
  @ApiProperty({ enum: ModerationStatus }) @IsEnum(ModerationStatus) status: ModerationStatus;
}

export class AdminReviewQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ModerationStatus }) @IsOptional() @IsEnum(ModerationStatus) status?: ModerationStatus;
}

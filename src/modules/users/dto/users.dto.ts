import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsEmail,
  IsEnum,
  IsIn,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
  MaxLength,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { Role, UserStatus } from '../../../common/enums.js';
import { PaginationQueryDto } from '../../../common/utils/pagination.js';
import { PHONE_REGEX, trim } from '../../auth/dto/auth.dto.js';

export class UpdateProfileDto {
  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @Length(1, 80)
  firstName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(80)
  lastName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @ValidateIf((_, v) => v !== '')
  @Matches(PHONE_REGEX, { message: 'phone must be 7-15 digits, optionally starting with +' })
  phone?: string;

  @ApiPropertyOptional({ description: 'URL returned by POST /uploads/images/avatars; "" removes the photo' })
  @IsOptional()
  @ValidateIf((_, v) => v !== '')
  @IsUrl({ protocols: ['https'], require_protocol: true })
  @MaxLength(512)
  avatarUrl?: string;
}

export class DeleteAccountDto {
  @ApiProperty()
  @IsString()
  @MaxLength(128)
  password: string;
}

export const USER_SORTS = ['newest', 'oldest', 'name', 'last_login'] as const;

export class AdminUserQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: Role })
  @IsOptional()
  @IsEnum(Role)
  role?: Role;

  @ApiPropertyOptional({ enum: UserStatus })
  @IsOptional()
  @IsEnum(UserStatus)
  status?: UserStatus;

  @ApiPropertyOptional({ enum: ['true', 'false'], description: 'Filter by confirmed email' })
  @IsOptional()
  @IsIn(['true', 'false'])
  verified?: 'true' | 'false';

  @ApiPropertyOptional({ enum: USER_SORTS, default: 'newest' })
  @IsOptional()
  @IsIn(USER_SORTS)
  sort?: (typeof USER_SORTS)[number];
}

export class UpdateUserStatusDto {
  @ApiProperty({ enum: [UserStatus.ACTIVE, UserStatus.SUSPENDED] })
  @IsIn([UserStatus.ACTIVE, UserStatus.SUSPENDED])
  status: UserStatus.ACTIVE | UserStatus.SUSPENDED;
}

const STAFF_ASSIGNABLE = [Role.CUSTOMER, Role.SUPPORT, Role.ADMIN, Role.SUPER_ADMIN] as const;

export class UpdateUserRoleDto {
  @ApiProperty({ enum: STAFF_ASSIGNABLE, description: 'Vendor role is granted only by approving a store' })
  @IsIn(STAFF_ASSIGNABLE)
  role: (typeof STAFF_ASSIGNABLE)[number];
}

export class CreateStaffDto {
  @ApiProperty()
  @trim()
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty()
  @trim()
  @IsString()
  @Length(1, 80)
  firstName: string;

  @ApiPropertyOptional()
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(80)
  lastName?: string;

  @ApiProperty({ minLength: 12 })
  @IsString()
  @MinLength(12)
  @MaxLength(128)
  password: string;

  @ApiProperty({ enum: [Role.SUPPORT, Role.ADMIN, Role.SUPER_ADMIN] })
  @IsIn([Role.SUPPORT, Role.ADMIN, Role.SUPER_ADMIN])
  role: Role.SUPPORT | Role.ADMIN | Role.SUPER_ADMIN;
}

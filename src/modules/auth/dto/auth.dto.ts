import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, Length, Matches, MaxLength, MinLength } from 'class-validator';

export const trim = () =>
  Transform(({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value));

export const PHONE_REGEX = /^\+?[0-9]{7,15}$/;

/** NIST 800-63B: length matters more than composition rules. */
class PasswordField {
  @ApiProperty({ minLength: 10, maxLength: 128 })
  @IsString()
  @MinLength(10)
  @MaxLength(128)
  password: string;
}

export class RegisterDto extends PasswordField {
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

  @ApiPropertyOptional({ example: '+919876543210' })
  @IsOptional()
  @trim()
  @Matches(PHONE_REGEX, { message: 'phone must be 7-15 digits, optionally starting with +' })
  phone?: string;

  @ApiPropertyOptional({ description: "A friend's referral code" })
  @IsOptional()
  @trim()
  @Matches(/^[A-Za-z0-9]{4,12}$/)
  referralCode?: string;
}

export class LoginDto {
  @ApiProperty()
  @trim()
  @IsEmail()
  @MaxLength(254)
  email: string;

  @ApiProperty()
  @IsString()
  @MaxLength(128)
  password: string;
}

export class ForgotPasswordDto {
  @ApiProperty()
  @trim()
  @IsEmail()
  @MaxLength(254)
  email: string;
}

export class TokenDto {
  @ApiProperty()
  @IsString()
  @Length(20, 200)
  token: string;
}

export class ResetPasswordDto extends PasswordField {
  @ApiProperty()
  @IsString()
  @Length(20, 200)
  token: string;
}

export class ChangePasswordDto {
  @ApiProperty()
  @IsString()
  @MaxLength(128)
  currentPassword: string;

  @ApiProperty({ minLength: 10, maxLength: 128 })
  @IsString()
  @MinLength(10)
  @MaxLength(128)
  newPassword: string;
}

/** 6-digit authenticator code or a recovery code like K7Q2-M9XD. */
const MFA_CODE = /^(\d{6}|[A-Za-z2-9]{4}-[A-Za-z2-9]{4})$/;

export class MfaCodeDto {
  @ApiProperty({ example: '123456' })
  @trim()
  @Matches(MFA_CODE, { message: 'code must be a 6-digit code or a recovery code' })
  code: string;
}

export class MfaLoginDto extends MfaCodeDto {
  @ApiProperty() @IsString() @Length(20, 2000) mfaToken: string;
}

export class MfaDisableDto extends MfaCodeDto {
  @ApiProperty() @IsString() @MaxLength(128) password: string;
}

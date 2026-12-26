import { AccessService } from '../access/access.service.js';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser, OptionalUser, Public } from '../../common/decorators.js';
import type { AuthUser } from '../../common/types.js';
import { randomToken } from '../../common/utils/crypto.util.js';
import { TurnstileGuard } from '../cloudflare/turnstile.guard.js';
import { UsersService } from '../users/users.service.js';
import { AuthService } from './auth.service.js';
import { CookieService } from './cookie.service.js';
import {
  ChangePasswordDto,
  ForgotPasswordDto,
  LoginDto,
  MfaCodeDto,
  MfaDisableDto,
  MfaLoginDto,
  RegisterDto,
  ResetPasswordDto,
  TokenDto,
} from './dto/auth.dto.js';
import { CsrfGuard } from './guards/csrf.guard.js';
import { MfaService } from './mfa.service.js';
import { SessionService } from './session.service.js';

const MINUTE = 60_000;

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
    private readonly cookies: CookieService,
    private readonly csrf: CsrfGuard,
    private readonly users: UsersService,
    private readonly mfa: MfaService,
    private readonly access: AccessService,
  ) {}

  /** Call once on app load (and after login/logout); send the token back in X-CSRF-Token. */
  @Public()
  @SkipThrottle()
  @Get('csrf')
  issueCsrf(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    let value: unknown = req.cookies?.[this.cookies.csrfCookie];
    if (typeof value !== 'string' || value.length < 32) {
      value = randomToken();
      this.cookies.setCsrfCookie(res, value as string);
    }
    return { csrfToken: this.csrf.sign(value as string) };
  }

  @Public()
  @UseGuards(TurnstileGuard)
  @Throttle({ default: { limit: 5, ttl: 10 * MINUTE } })
  @Post('register')
  async register(@Body() dto: RegisterDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { user, tokens } = await this.auth.register(dto, req);
    this.cookies.setSessionCookies(res, tokens);
    return { user };
  }

  @Public()
  @UseGuards(TurnstileGuard)
  @Throttle({ default: { limit: 10, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.OK)
  @Post('login')
  async login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const result = await this.auth.login(dto, req);
    if ('mfaRequired' in result) return result; // client now calls POST /auth/login/mfa
    this.cookies.setSessionCookies(res, result.tokens);
    return { user: result.user };
  }

  /** Step 2 of login for accounts with two-factor authentication. */
  @Public()
  @Throttle({ default: { limit: 5, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.OK)
  @Post('login/mfa')
  async loginMfa(@Body() dto: MfaLoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const { user, tokens } = await this.auth.loginWithMfa(dto.mfaToken, dto.code, req);
    this.cookies.setSessionCookies(res, tokens);
    return { user };
  }

  /** Starts 2FA setup: show `otpauthUrl` as a QR code (or the `secret` for manual entry). */
  @Throttle({ default: { limit: 5, ttl: 15 * MINUTE } })
  @Post('mfa/setup')
  mfaSetup(@CurrentUser() user: AuthUser) {
    return this.mfa.setup(user);
  }

  /** Confirms setup with a code from the app. Returns recovery codes once: the user must save them. */
  @Throttle({ default: { limit: 10, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.OK)
  @Post('mfa/enable')
  mfaEnable(@CurrentUser() user: AuthUser, @Body() dto: MfaCodeDto, @Req() req: Request) {
    return this.mfa.enable(user, dto.code, req);
  }

  @Throttle({ default: { limit: 5, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.OK)
  @Post('mfa/disable')
  mfaDisable(@CurrentUser() user: AuthUser, @Body() dto: MfaDisableDto, @Req() req: Request) {
    return this.mfa.disable(user, dto.password, dto.code, req);
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: MINUTE } })
  @HttpCode(HttpStatus.OK)
  @Post('refresh')
  async refresh(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    const token: unknown = req.cookies?.[this.cookies.refreshCookie];
    try {
      const { tokens, user } = await this.sessions.rotate(typeof token === 'string' ? token : undefined);
      this.cookies.setSessionCookies(res, tokens);
      return { user: await this.users.getProfile(user.id) };
    } catch (err) {
      this.cookies.clearSessionCookies(res);
      throw err;
    }
  }

  @Public()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout')
  async logout(
    @OptionalUser() user: AuthUser | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    // Public so an expired access token can still clear cookies; revocation needs the verified session id.
    await this.auth.logout(user, req);
    this.cookies.clearSessionCookies(res);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout-all')
  async logoutAll(@CurrentUser() user: AuthUser, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutAll(user, req);
    this.cookies.clearSessionCookies(res);
  }

  @Get('me')
  async me(@CurrentUser() user: AuthUser) {
    const [profile, access] = await Promise.all([this.users.getProfile(user.id), this.access.describe(user)]);
    return { ...profile, ...access };
  }

  @Get('sessions')
  async listSessions(@CurrentUser() user: AuthUser) {
    const sessions = await this.sessions.listActive(user.id);
    return sessions.map((s) => ({ ...s, current: s.id === user.sessionId }));
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('sessions/:id')
  revokeSession(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.auth.revokeSession(user, id, req);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('logout-others')
  logoutOthers(@CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.auth.logoutOthers(user, req);
  }

  @Throttle({ default: { limit: 5, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('change-password')
  changePassword(@CurrentUser() user: AuthUser, @Body() dto: ChangePasswordDto, @Req() req: Request) {
    return this.auth.changePassword(user, dto, req);
  }

  @Public()
  @UseGuards(TurnstileGuard)
  @Throttle({ default: { limit: 3, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.ACCEPTED)
  @Post('forgot-password')
  async forgotPassword(@Body() dto: ForgotPasswordDto, @Req() req: Request) {
    await this.auth.forgotPassword(dto.email, req);
    return { message: 'If an account exists for this email, a reset link has been sent.' };
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('reset-password')
  resetPassword(@Body() dto: ResetPasswordDto, @Req() req: Request) {
    return this.auth.resetPassword(dto, req);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('verify-email')
  verifyEmail(@Body() dto: TokenDto) {
    return this.auth.verifyEmail(dto.token);
  }

  @Throttle({ default: { limit: 3, ttl: 15 * MINUTE } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('resend-verification')
  resendVerification(@CurrentUser() user: AuthUser, @Req() req: Request) {
    return this.auth.resendVerification(user, req);
  }
}

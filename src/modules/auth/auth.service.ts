import { LoyaltyService } from '../loyalty/loyalty.module.js';
import {
  BadRequestException,
  NotFoundException,
  ConflictException,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { IsNull, MoreThan, Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { Role, UserStatus, UserTokenType } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { randomToken, sha256 } from '../../common/utils/crypto.util.js';
import { normalizeEmail } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { MailService } from '../mail/mail.service.js';
import { User } from '../users/entities/user.entity.js';
import { UsersService } from '../users/users.service.js';
import type { ChangePasswordDto, LoginDto, RegisterDto, ResetPasswordDto } from './dto/auth.dto.js';
import { UserToken } from './entities/user-token.entity.js';
import { MfaService } from './mfa.service.js';
import { PasswordService } from './password.service.js';
import { SessionService, type IssuedTokens } from './session.service.js';

const INVALID_CREDENTIALS = 'Invalid email or password';
const RESET_TTL_MS = 30 * 60 * 1000;
const VERIFY_TTL_MS = 24 * 60 * 60 * 1000;

@Injectable()
export class AuthService {
  private readonly auth: AppConfig['auth'];
  private readonly webAppUrl: string;
  private readonly adminAppUrl: string;

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    @InjectRepository(UserToken) private readonly tokens: Repository<UserToken>,
    private readonly usersService: UsersService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly mfa: MfaService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly loyalty: LoyaltyService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.auth = config.get('auth', { infer: true });
    this.webAppUrl = config.get('webAppUrl', { infer: true });
    this.adminAppUrl = config.get('adminAppUrl', { infer: true });
  }

  async register(dto: RegisterDto, req: Request): Promise<{ user: User; tokens: IssuedTokens }> {
    const email = normalizeEmail(dto.email);
    this.assertPasswordNotEmail(dto.password, email);
    if (await this.users.exists({ where: { email } })) {
      throw new ConflictException('An account with this email already exists');
    }

    const user = await this.users.save(
      this.users.create({
        email,
        passwordHash: await this.passwords.hash(dto.password),
        firstName: dto.firstName,
        lastName: dto.lastName ?? null,
        phone: dto.phone ?? null,
        passwordChangedAt: new Date(),
      }),
    );
    await this.loyalty.recordReferral(user.id, dto.referralCode);
    await this.sendVerificationEmail(user, req);
    this.audit.record({ action: 'auth.register', actorId: user.id, actorRole: user.role, req });

    const tokens = await this.sessions.createSession(user, req);
    return { user: await this.usersService.getProfile(user.id), tokens };
  }

  async login(
    dto: LoginDto,
    req: Request,
  ): Promise<{ user: User; tokens: IssuedTokens } | { mfaRequired: true; mfaToken: string }> {
    const email = normalizeEmail(dto.email);
    const user = await this.users
      .createQueryBuilder('user')
      .addSelect(['user.passwordHash', 'user.failedLoginAttempts', 'user.lockedUntil'])
      .where('user.email = :email', { email })
      .getOne();

    if (!user || user.status === UserStatus.DELETED) {
      await this.passwords.burnTime(dto.password);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    if (user.lockedUntil && user.lockedUntil > new Date()) {
      await this.passwords.burnTime(dto.password);
      this.audit.record({ action: 'auth.login_locked', actorId: user.id, req });
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    if (!(await this.passwords.verify(user.passwordHash, dto.password))) {
      await this.registerFailedLogin(user, req);
      throw new UnauthorizedException(INVALID_CREDENTIALS);
    }

    // Status is only revealed after the password was proven, so it cannot be used to enumerate accounts.
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException('This account is suspended. Please contact support.');
    }

    if (this.passwords.needsRehash(user.passwordHash)) {
      await this.users.update(user.id, { passwordHash: await this.passwords.hash(dto.password) });
    }

    // Second factor: no session until a valid authenticator/recovery code is presented.
    if (user.mfaEnabledAt) {
      this.audit.record({ action: 'auth.mfa_challenge', actorId: user.id, req });
      return { mfaRequired: true, mfaToken: this.mfa.issueChallenge(user.id) };
    }
    return this.finishLogin(user, req);
  }

  async loginWithMfa(mfaToken: string, code: string, req: Request) {
    // Signature first: a forged token is rejected before anything is counted against any account.
    const userId = await this.mfa.verifyChallenge(mfaToken);
    const record = await this.users
      .createQueryBuilder('user')
      .addSelect(['user.failedLoginAttempts', 'user.lockedUntil'])
      .where('user.id = :id', { id: userId })
      .getOneOrFail();
    if (record.lockedUntil && record.lockedUntil > new Date()) throw new UnauthorizedException(INVALID_CREDENTIALS);

    let user: User;
    try {
      user = await this.mfa.checkLoginCode(userId, code);
    } catch (err) {
      // Wrong codes count towards the same lockout as wrong passwords.
      await this.registerFailedLogin(record, req);
      throw err;
    }
    if (user.status !== UserStatus.ACTIVE)
      throw new ForbiddenException('This account is suspended. Please contact support.');
    return this.finishLogin(user, req);
  }

  private async finishLogin(user: User, req: Request): Promise<{ user: User; tokens: IssuedTokens }> {
    await this.users.update(user.id, { failedLoginAttempts: 0, lockedUntil: null, lastLoginAt: new Date() });
    this.audit.record({ action: 'auth.login', actorId: user.id, actorRole: user.role, req });
    const tokens = await this.sessions.createSession(user, req);
    return { user: await this.usersService.getProfile(user.id), tokens };
  }

  async logout(user: AuthUser | undefined, req: Request): Promise<void> {
    if (!user) return;
    await this.sessions.revoke(user.sessionId, 'logout');
    this.audit.record({ action: 'auth.logout', req });
  }

  async logoutAll(user: AuthUser, req: Request): Promise<void> {
    await this.sessions.revokeAllForUser(user.id, 'logout_all');
    this.audit.record({ action: 'auth.logout_all', req });
  }

  /** Signs out every other device; this one stays signed in. */
  async logoutOthers(user: AuthUser, req: Request): Promise<void> {
    await this.sessions.revokeAllForUser(user.id, 'logout_others', user.sessionId);
    this.audit.record({ action: 'auth.logout_others', req });
  }

  /** Signs out one other device. The current one signs out through /auth/logout. */
  async revokeSession(user: AuthUser, sessionId: string, req: Request): Promise<void> {
    if (sessionId === user.sessionId)
      throw new BadRequestException('This is the device you are using. Sign out from the menu instead.');
    if (!(await this.sessions.revokeOwn(user.id, sessionId, 'revoked_by_user')))
      throw new NotFoundException('That session has already ended');
    this.audit.record({ action: 'auth.session_revoked', entityType: 'session', entityId: sessionId, req });
  }

  async changePassword(user: AuthUser, dto: ChangePasswordDto, req: Request): Promise<void> {
    const record = await this.users
      .createQueryBuilder('user')
      .addSelect('user.passwordHash')
      .where('user.id = :id', { id: user.id })
      .getOneOrFail();

    if (!(await this.passwords.verify(record.passwordHash, dto.currentPassword))) {
      throw new BadRequestException('Current password is incorrect');
    }
    this.assertPasswordNotEmail(dto.newPassword, record.email);

    await this.users.update(user.id, {
      passwordHash: await this.passwords.hash(dto.newPassword),
      passwordChangedAt: new Date(),
    });
    // Sign out every other device; keep the session that made the change.
    await this.sessions.revokeAllForUser(user.id, 'password_changed', user.sessionId);
    this.audit.record({ action: 'auth.password_changed', req });
  }

  /** Always succeeds from the caller's view so it cannot be used to discover registered emails. */
  async forgotPassword(emailInput: string, req: Request): Promise<void> {
    const email = normalizeEmail(emailInput);
    const user = await this.users.findOne({ where: { email, status: UserStatus.ACTIVE } });
    if (!user) return;

    const token = await this.createToken(user.id, UserTokenType.PASSWORD_RESET, RESET_TTL_MS);
    const app = this.appFor(user.role, req);
    this.mail.sendPasswordReset(
      user.email,
      `${app.url}/reset-password?token=${encodeURIComponent(token)}`,
      app.audience,
      RESET_TTL_MS / 60_000,
    );
    this.audit.record({ action: 'auth.password_reset_requested', actorId: user.id, req });
  }

  async resetPassword(dto: ResetPasswordDto, req: Request): Promise<void> {
    const token = await this.consumeToken(dto.token, UserTokenType.PASSWORD_RESET);
    const user = await this.users.findOneByOrFail({ id: token.userId });
    this.assertPasswordNotEmail(dto.password, user.email);

    await this.users.update(user.id, {
      passwordHash: await this.passwords.hash(dto.password),
      passwordChangedAt: new Date(),
      failedLoginAttempts: 0,
      lockedUntil: null,
    });
    await this.sessions.revokeAllForUser(user.id, 'password_reset');
    this.audit.record({ action: 'auth.password_reset', actorId: user.id, req });
  }

  async verifyEmail(rawToken: string): Promise<void> {
    const token = await this.consumeToken(rawToken, UserTokenType.EMAIL_VERIFICATION);
    await this.users.update(token.userId, { emailVerifiedAt: new Date() });
  }

  async resendVerification(user: AuthUser, req?: Request): Promise<void> {
    const record = await this.users.findOneByOrFail({ id: user.id });
    if (record.emailVerifiedAt) throw new BadRequestException('Email is already verified');
    await this.sendVerificationEmail(record, req);
  }

  private async sendVerificationEmail(user: User, req?: Request): Promise<void> {
    const token = await this.createToken(user.id, UserTokenType.EMAIL_VERIFICATION, VERIFY_TTL_MS);
    const app = this.appFor(user.role, req);
    this.mail.sendEmailVerification(
      user.email,
      `${app.url}/verify-email?token=${encodeURIComponent(token)}`,
      app.audience,
    );
  }

  /**
   * Which app an email link opens. Sellers and staff use the admin panel / Seller Hub; shoppers use the
   * shop. A shopper account acting in the admin panel (applying to sell) also gets admin links.
   */
  private appFor(role: Role, req?: Request): { url: string; audience: 'customer' | 'seller' | 'staff' } {
    if (role === Role.VENDOR) return { url: this.adminAppUrl, audience: 'seller' };
    if (role !== Role.CUSTOMER) return { url: this.adminAppUrl, audience: 'staff' };
    const origin = req?.get('origin') ?? '';
    const fromAdmin = Boolean(origin) && origin === new URL(this.adminAppUrl).origin;
    return fromAdmin ? { url: this.adminAppUrl, audience: 'seller' } : { url: this.webAppUrl, audience: 'customer' };
  }

  private async registerFailedLogin(user: User, req: Request): Promise<void> {
    const attempts = (user.failedLoginAttempts ?? 0) + 1;
    const locked = attempts >= this.auth.loginMaxAttempts;
    await this.users.update(user.id, {
      failedLoginAttempts: locked ? 0 : attempts,
      lockedUntil: locked ? new Date(Date.now() + this.auth.loginLockMinutes * 60_000) : user.lockedUntil,
    });
    this.audit.record({
      action: locked ? 'auth.account_locked' : 'auth.login_failed',
      actorId: user.id,
      metadata: { attempts },
      req,
    });
  }

  /** Link for an invited account to choose its password (store team invites). Valid for 72 hours. */
  async passwordSetupLink(userId: string): Promise<string> {
    const token = await this.createToken(userId, UserTokenType.PASSWORD_RESET, 72 * 60 * 60 * 1000);
    // Invited store team members sign in at the Seller Hub.
    return `${this.adminAppUrl}/reset-password?token=${encodeURIComponent(token)}`;
  }

  private async createToken(userId: string, type: UserTokenType, ttlMs: number): Promise<string> {
    // Only the newest link of each type is valid.
    await this.tokens.update({ userId, type, usedAt: IsNull() }, { usedAt: new Date() });
    const token = randomToken();
    await this.tokens.save(
      this.tokens.create({ userId, type, tokenHash: sha256(token), expiresAt: new Date(Date.now() + ttlMs) }),
    );
    return token;
  }

  private async consumeToken(rawToken: string, type: UserTokenType): Promise<UserToken> {
    const token = await this.tokens.findOne({
      where: { tokenHash: sha256(rawToken), type, usedAt: IsNull(), expiresAt: MoreThan(new Date()) },
    });
    if (!token) throw new BadRequestException('This link is invalid or has expired');

    const result = await this.tokens.update({ id: token.id, usedAt: IsNull() }, { usedAt: new Date() });
    if (!result.affected) throw new BadRequestException('This link is invalid or has expired');
    return token;
  }

  private assertPasswordNotEmail(password: string, email: string): void {
    const localPart = email.split('@')[0]!.toLowerCase();
    if (localPart.length >= 4 && password.toLowerCase().includes(localPart)) {
      throw new BadRequestException('Password must not contain your email address');
    }
  }
}

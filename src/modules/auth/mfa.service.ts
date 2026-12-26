import { BadRequestException, ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import type { AuthUser } from '../../common/types.js';
import { decryptField, encryptField, safeEqual, sha256 } from '../../common/utils/crypto.util.js';
import { generateRecoveryCodes, generateTotpSecret, otpauthUrl, verifyTotp } from '../../common/utils/totp.js';
import { AuditService } from '../audit/audit.service.js';
import { User } from '../users/entities/user.entity.js';
import { PasswordService } from './password.service.js';
import { SessionService } from './session.service.js';

const MFA_TOKEN_TTL_SECONDS = 300;
const MFA_AUDIENCE = 'mogo-mfa';

/** TOTP two-factor authentication (Google Authenticator, Authy, Microsoft Authenticator…). */
@Injectable()
export class MfaService {
  private readonly key: Buffer;
  private readonly issuer: string;

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly jwt: JwtService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.key = config.get('encryptionKey', { infer: true });
    this.issuer = config.get('appName', { infer: true });
  }

  /** Step 1: create a secret. The user scans the otpauth URL (QR code) in their app. */
  async setup(actor: AuthUser) {
    const user = await this.users.findOneByOrFail({ id: actor.id });
    if (user.mfaEnabledAt) throw new ConflictException('Two-factor authentication is already enabled');
    const secret = generateTotpSecret();
    await this.users.update(user.id, { mfaSecretEncrypted: encryptField(secret, this.key) });
    return { secret, otpauthUrl: otpauthUrl(secret, user.email, this.issuer) };
  }

  /** Step 2: prove the app works by entering a code. Returns one-time recovery codes (shown once). */
  async enable(actor: AuthUser, code: string, req: Request) {
    const user = await this.loadSecrets(actor.id);
    if (user.mfaEnabledAt) throw new ConflictException('Two-factor authentication is already enabled');
    if (!user.mfaSecretEncrypted) throw new BadRequestException('Start setup first');

    const counter = verifyTotp(decryptField(user.mfaSecretEncrypted, this.key), code, null);
    if (counter === null) throw new BadRequestException('Invalid code. Check your phone clock and try again.');

    const recoveryCodes = generateRecoveryCodes();
    await this.users.update(user.id, {
      mfaEnabledAt: new Date(),
      mfaLastCounter: String(counter),
      mfaRecoveryCodeHashes: recoveryCodes.map((c) => sha256(c)),
    });
    // Other devices must sign in again with the second factor.
    await this.sessions.revokeAllForUser(user.id, 'mfa_enabled', actor.sessionId);
    this.audit.record({ action: 'auth.mfa_enabled', req });
    return { enabled: true, recoveryCodes };
  }

  async disable(actor: AuthUser, password: string, code: string, req: Request) {
    const user = await this.loadSecrets(actor.id, true);
    if (!user.mfaEnabledAt) throw new BadRequestException('Two-factor authentication is not enabled');
    if (!(await this.passwords.verify(user.passwordHash, password)))
      throw new BadRequestException('Password is incorrect');
    await this.assertCode(user, code);
    await this.users.update(user.id, {
      mfaEnabledAt: null,
      mfaSecretEncrypted: null,
      mfaLastCounter: null,
      mfaRecoveryCodeHashes: null,
    });
    this.audit.record({ action: 'auth.mfa_disabled', req });
    return { enabled: false };
  }

  /** Short-lived proof that the password step succeeded; exchanged for a session with a valid code. */
  issueChallenge(userId: string): string {
    return this.jwt.sign({ sub: userId, purpose: 'mfa' }, { audience: MFA_AUDIENCE, expiresIn: MFA_TOKEN_TTL_SECONDS });
  }

  /** Validates the signed challenge from step 1 of login and returns the user id it was issued for. */
  async verifyChallenge(mfaToken: string): Promise<string> {
    let payload: { sub?: string; purpose?: string };
    try {
      payload = await this.jwt.verifyAsync(mfaToken, { audience: MFA_AUDIENCE });
    } catch {
      throw new UnauthorizedException('Sign-in expired. Please log in again.');
    }
    if (payload.purpose !== 'mfa' || !payload.sub)
      throw new UnauthorizedException('Sign-in expired. Please log in again.');
    return payload.sub;
  }

  async checkLoginCode(userId: string, code: string): Promise<User> {
    const user = await this.loadSecrets(userId);
    if (!user.mfaEnabledAt) throw new UnauthorizedException('Sign-in expired. Please log in again.');
    await this.assertCode(user, code);
    return user;
  }

  /** Accepts a TOTP code or a one-time recovery code; both are single-use. */
  private async assertCode(user: User, code: string): Promise<void> {
    const normalized = code.trim().toUpperCase();
    if (/^\d{6}$/.test(normalized)) {
      const last = user.mfaLastCounter === null ? null : Number(user.mfaLastCounter);
      const counter = verifyTotp(decryptField(user.mfaSecretEncrypted!, this.key), normalized, last);
      if (counter === null) throw new UnauthorizedException('Invalid authentication code');
      // Conditional update: two parallel requests with the same code cannot both pass.
      const result = await this.users
        .createQueryBuilder()
        .update(User)
        .set({ mfaLastCounter: String(counter) })
        .where('id = :id AND ("mfaLastCounter" IS NULL OR "mfaLastCounter" < :counter)', { id: user.id, counter })
        .execute();
      if (!result.affected) throw new UnauthorizedException('Invalid authentication code');
      return;
    }

    const hash = sha256(normalized);
    const hashes = user.mfaRecoveryCodeHashes ?? [];
    const match = hashes.find((h) => safeEqual(h, hash));
    if (!match) throw new UnauthorizedException('Invalid authentication code');
    await this.users.update(user.id, { mfaRecoveryCodeHashes: hashes.filter((h) => h !== match) });
    this.audit.record({
      action: 'auth.mfa_recovery_code_used',
      actorId: user.id,
      metadata: { remaining: hashes.length - 1 },
    });
  }

  private loadSecrets(id: string, withPassword = false): Promise<User> {
    const qb = this.users
      .createQueryBuilder('user')
      .addSelect(['user.mfaSecretEncrypted', 'user.mfaLastCounter', 'user.mfaRecoveryCodeHashes'])
      .where('user.id = :id', { id });
    if (withPassword) qb.addSelect('user.passwordHash');
    return qb.getOneOrFail();
  }
}

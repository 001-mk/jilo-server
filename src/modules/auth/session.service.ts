import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { IsNull, MoreThan, Not, Repository } from 'typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { Role, UserStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { randomToken, safeEqual, sha256 } from '../../common/utils/crypto.util.js';
import { User } from '../users/entities/user.entity.js';
import { CookieService } from './cookie.service.js';
import { Session } from './entities/session.entity.js';

interface AccessTokenPayload {
  sub: string;
  sid: string;
  role: Role;
  email: string;
}

export interface IssuedTokens {
  accessToken: string;
  accessTtlSeconds: number;
  refreshToken: string;
  refreshExpiresAt: Date;
}

/** Concurrent tabs may refresh at the same moment; the loser gets 401 instead of a full logout. */
const ROTATION_GRACE_MS = 15_000;

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  private readonly auth: AppConfig['auth'];

  constructor(
    @InjectRepository(Session) private readonly sessions: Repository<Session>,
    private readonly jwt: JwtService,
    private readonly cookies: CookieService,
    config: ConfigService<AppConfig, true>,
  ) {
    this.auth = config.get('auth', { infer: true });
  }

  async createSession(user: Pick<User, 'id' | 'email' | 'role'>, req: Request): Promise<IssuedTokens> {
    const secret = randomToken();
    const session = await this.sessions.save(
      this.sessions.create({
        userId: user.id,
        refreshTokenHash: sha256(secret),
        expiresAt: this.refreshExpiry(),
        ip: req.ip?.slice(0, 45) ?? null,
        userAgent: req.get('user-agent')?.slice(0, 255) ?? null,
        lastUsedAt: new Date(),
      }),
    );
    return this.issue(user, session, secret);
  }

  /** Rotates the refresh token. Detects replay of an already-rotated token and kills the session. */
  async rotate(refreshToken: string | undefined): Promise<{ tokens: IssuedTokens; user: User }> {
    const [sessionId, secret] = (refreshToken ?? '').split('.');
    if (!sessionId || !secret || !/^[0-9a-f-]{36}$/i.test(sessionId)) {
      throw new UnauthorizedException('Session expired');
    }

    const session = await this.sessions.findOne({ where: { id: sessionId }, relations: { user: true } });
    if (!session || session.revokedAt || session.expiresAt < new Date()) {
      throw new UnauthorizedException('Session expired');
    }

    const presentedHash = sha256(secret);
    if (!safeEqual(presentedHash, session.refreshTokenHash)) {
      const isPrevious = session.previousTokenHash && safeEqual(presentedHash, session.previousTokenHash);
      const withinGrace = session.rotatedAt && Date.now() - session.rotatedAt.getTime() < ROTATION_GRACE_MS;
      if (!(isPrevious && withinGrace)) {
        await this.revoke(session.id, 'refresh_token_reuse');
        this.logger.warn(`Refresh token reuse detected for session ${session.id} (user ${session.userId})`);
      }
      throw new UnauthorizedException('Session expired');
    }

    if (session.user.status !== UserStatus.ACTIVE) {
      await this.revoke(session.id, 'user_inactive');
      throw new UnauthorizedException('Session expired');
    }

    const nextSecret = randomToken();
    // Conditional update makes rotation atomic: two concurrent refreshes cannot both win.
    const result = await this.sessions.update(
      { id: session.id, refreshTokenHash: session.refreshTokenHash },
      {
        previousTokenHash: session.refreshTokenHash,
        refreshTokenHash: sha256(nextSecret),
        rotatedAt: new Date(),
        lastUsedAt: new Date(),
      },
    );
    if (!result.affected) throw new UnauthorizedException('Session expired');

    return { tokens: this.issue(session.user, session, nextSecret), user: session.user };
  }

  /**
   * Resolves the user behind the access-token cookie.
   * `checkSession` also confirms the session is still live and the account active,
   * so logout, suspension and password changes take effect immediately.
   */
  async authenticate(req: Request, checkSession: boolean): Promise<AuthUser | null> {
    const token: unknown = req.cookies?.[this.cookies.accessCookie];
    if (typeof token !== 'string' || !token) return null;

    let payload: AccessTokenPayload;
    try {
      payload = await this.jwt.verifyAsync<AccessTokenPayload>(token);
    } catch {
      return null;
    }

    if (!checkSession) {
      return { id: payload.sub, email: payload.email, role: payload.role, sessionId: payload.sid };
    }

    const session = await this.sessions.findOne({
      where: { id: payload.sid, userId: payload.sub, revokedAt: IsNull() },
      relations: { user: true },
    });
    if (!session || session.expiresAt < new Date() || session.user.status !== UserStatus.ACTIVE) {
      return null;
    }
    // Role comes from the database, so a demotion applies without waiting for token expiry.
    return { id: session.user.id, email: session.user.email, role: session.user.role, sessionId: session.id };
  }

  async revoke(sessionId: string, reason: string): Promise<void> {
    await this.sessions.update(
      { id: sessionId, revokedAt: IsNull() },
      { revokedAt: new Date(), revokedReason: reason },
    );
  }

  async revokeAllForUser(userId: string, reason: string, exceptSessionId?: string): Promise<void> {
    await this.sessions.update(
      { userId, revokedAt: IsNull(), ...(exceptSessionId ? { id: Not(exceptSessionId) } : {}) },
      { revokedAt: new Date(), revokedReason: reason },
    );
  }

  /** Revokes one of the user's own sessions. False when it is not theirs or already ended. */
  async revokeOwn(userId: string, sessionId: string, reason: string): Promise<boolean> {
    const r = await this.sessions.update(
      { id: sessionId, userId, revokedAt: IsNull() },
      { revokedAt: new Date(), revokedReason: reason },
    );
    return Boolean(r.affected);
  }

  /** Sessions that can still be used (not signed out, not expired). */
  listActive(userId: string): Promise<Session[]> {
    return this.sessions.find({
      where: { userId, revokedAt: IsNull(), expiresAt: MoreThan(new Date()) },
      select: { id: true, ip: true, userAgent: true, createdAt: true, lastUsedAt: true, expiresAt: true },
      order: { lastUsedAt: 'DESC' },
    });
  }

  private issue(user: Pick<User, 'id' | 'email' | 'role'>, session: Session, secret: string): IssuedTokens {
    const payload: AccessTokenPayload = { sub: user.id, sid: session.id, role: user.role, email: user.email };
    return {
      accessToken: this.jwt.sign(payload),
      accessTtlSeconds: this.auth.accessTtlSeconds,
      refreshToken: `${session.id}.${secret}`,
      refreshExpiresAt: session.expiresAt,
    };
  }

  private refreshExpiry(): Date {
    return new Date(Date.now() + this.auth.refreshTtlDays * 24 * 60 * 60 * 1000);
  }
}

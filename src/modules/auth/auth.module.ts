import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { AppConfig } from '../../config/configuration.js';
import { User } from '../users/entities/user.entity.js';
import { UsersModule } from '../users/users.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';
import { CookieService } from './cookie.service.js';
import { Session } from './entities/session.entity.js';
import { UserToken } from './entities/user-token.entity.js';
import { CsrfGuard } from './guards/csrf.guard.js';
import { JwtAuthGuard } from './guards/jwt-auth.guard.js';
import { RolesGuard } from './guards/roles.guard.js';
import { MfaRequiredGuard } from './guards/mfa.guard.js';
import { MfaService } from './mfa.service.js';
import { PasswordService } from './password.service.js';
import { SessionService } from './session.service.js';

/** Global so the app-wide guards and any module can reach sessions, passwords and cookies. */
@Global()
@Module({
  imports: [
    TypeOrmModule.forFeature([User, Session, UserToken]),
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<AppConfig, true>) => {
        const auth = config.get('auth', { infer: true });
        return {
          secret: auth.accessSecret,
          signOptions: {
            algorithm: 'HS256',
            expiresIn: auth.accessTtlSeconds,
            issuer: auth.issuer,
            audience: auth.audience,
          },
          verifyOptions: { algorithms: ['HS256'], issuer: auth.issuer, audience: auth.audience },
        };
      },
    }),
    UsersModule,
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    SessionService,
    PasswordService,
    CookieService,
    CsrfGuard,
    JwtAuthGuard,
    RolesGuard,
    MfaService,
    MfaRequiredGuard,
  ],
  exports: [
    AuthService,
    SessionService,
    PasswordService,
    CookieService,
    CsrfGuard,
    JwtAuthGuard,
    RolesGuard,
    MfaRequiredGuard,
    TypeOrmModule,
  ],
})
export class AuthModule {}

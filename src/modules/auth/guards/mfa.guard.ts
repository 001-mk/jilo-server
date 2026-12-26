import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UseGuards,
  applyDecorators,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Request } from 'express';
import { Repository } from 'typeorm';
import type { AppConfig } from '../../../config/configuration.js';
import { User } from '../../users/entities/user.entity.js';

export const MFA_REQUIRED_KEY = 'mfaRequired';

@Injectable()
export class MfaRequiredGuard implements CanActivate {
  private readonly enforced: boolean;

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    config: ConfigService<AppConfig, true>,
  ) {
    this.enforced = config.get('auth', { infer: true }).mfaRequiredForMoney;
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (!this.enforced) return true;
    const { user } = context.switchToHttp().getRequest<Request>();
    if (!user) return false;
    const record = await this.users.findOne({ where: { id: user.id }, select: { id: true, mfaEnabledAt: true } });
    if (!record?.mfaEnabledAt) {
      throw new ForbiddenException('Enable two-factor authentication (Account > Security) to use this feature');
    }
    return true;
  }
}

/** Money-moving and finance endpoints: the caller must have 2FA turned on. */
export const RequireMfa = () => applyDecorators(SetMetadata(MFA_REQUIRED_KEY, true), UseGuards(MfaRequiredGuard));

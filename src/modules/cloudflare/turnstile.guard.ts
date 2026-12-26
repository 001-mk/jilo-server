import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { TurnstileService } from './turnstile.service.js';

export const TURNSTILE_HEADER = 'cf-turnstile-response';

/** Apply with @UseGuards(TurnstileGuard) on forms bots target: register, login, password reset, contact. */
@Injectable()
export class TurnstileGuard implements CanActivate {
  constructor(private readonly turnstile: TurnstileService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const ok = await this.turnstile.verify(req.get(TURNSTILE_HEADER), req.ip);
    if (!ok) throw new ForbiddenException('Bot verification failed. Please retry the challenge.');
    return true;
  }
}

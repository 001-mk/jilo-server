import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from '../../../common/decorators.js';
import { SessionService } from '../session.service.js';

/** Global guard: every route requires a live session unless marked @Public(). */
@Injectable()
export class JwtAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: SessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    // Public routes only need the signature check (used for personalisation, never authorization).
    const user = await this.sessions.authenticate(req, !isPublic);
    if (user) req.user = user;

    if (isPublic) return true;
    if (!user) throw new UnauthorizedException('Authentication required');
    return true;
  }
}

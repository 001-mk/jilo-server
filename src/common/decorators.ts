import type { Permission } from './permissions.js';
import { ExecutionContext, SetMetadata, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import type { Request } from 'express';
import type { Role } from './enums.js';
import type { AuthUser, VendorContext } from './types.js';

export const IS_PUBLIC_KEY = 'isPublic';
/** Route needs no login. A valid session is still attached to `req.user` if present. */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);

export const ROLES_KEY = 'roles';

export const PERMISSIONS_KEY = 'permissions';
/** Required permission(s): any one of them is enough. Platform ones are checked for staff, store.* ones for seller teams. */
export const Can = (...permissions: Permission[]) => SetMetadata(PERMISSIONS_KEY, permissions);
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

export const SKIP_CSRF_KEY = 'skipCsrf';
/** Only for server-to-server endpoints authenticated another way (e.g. signed webhooks). */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF_KEY, true);

export const CurrentUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthUser => {
  const req = ctx.switchToHttp().getRequest<Request>();
  if (!req.user) throw new UnauthorizedException();
  return req.user;
});

/** The user if the request carries a valid session, otherwise undefined. For @Public routes. */
export const OptionalUser = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthUser | undefined => ctx.switchToHttp().getRequest<Request>().user,
);

/** The approved vendor resolved by ApprovedVendorGuard. */
export const CurrentVendor = createParamDecorator((_data: unknown, ctx: ExecutionContext): VendorContext => {
  const req = ctx.switchToHttp().getRequest<Request>();
  if (!req.vendor) throw new UnauthorizedException();
  return req.vendor;
});

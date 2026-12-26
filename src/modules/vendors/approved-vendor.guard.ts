import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { InjectDataSource } from '@nestjs/typeorm';
import type { Request } from 'express';
import { DataSource } from 'typeorm';
import { PERMISSIONS_KEY } from '../../common/decorators.js';
import { Role, VendorStatus } from '../../common/enums.js';
import { isStorePermission, type Permission } from '../../common/permissions.js';
import { AccessService } from '../access/access.service.js';
import { Vendor } from './vendor.entity.js';

/**
 * Use on every /vendor/* controller together with @Roles(Role.VENDOR).
 * Resolves the caller's store (as owner or team member) into req.vendor and checks any
 * @Can('store.…') permission; services then scope every query by that vendor id, so one
 * store can never touch another's data.
 */
@Injectable()
export class ApprovedVendorGuard implements CanActivate {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly access: AccessService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    if (req.user?.role !== Role.VENDOR) throw new ForbiddenException('Vendor account required');

    const store = await this.access.storeAccess(req.user.id);
    const vendor = store
      ? await this.dataSource.getRepository(Vendor).findOne({
          where: { id: store.vendorId },
          select: { id: true, storeName: true, status: true, commissionRate: true },
        })
      : null;
    if (!store || !vendor || vendor.status !== VendorStatus.APPROVED) {
      throw new ForbiddenException('Your store is not active');
    }
    const wanted = (
      this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? []
    ).filter(isStorePermission);
    if (wanted.length && !wanted.some((p) => store.permissions.includes(p))) {
      throw new ForbiddenException(
        store.isOwner ? 'Not allowed' : 'Your store role does not allow this. Ask the store owner for access.',
      );
    }
    req.vendor = {
      id: vendor.id,
      storeName: vendor.storeName,
      status: vendor.status,
      commissionRate: vendor.commissionRate,
      isOwner: store.isOwner,
      permissions: store.permissions,
    };
    return true;
  }
}

import {
  BadRequestException,
  Body,
  CanActivate,
  ConflictException,
  Controller,
  Delete,
  ExecutionContext,
  ForbiddenException,
  Get,
  Global,
  HttpCode,
  HttpStatus,
  Injectable,
  Module,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { InjectDataSource } from '@nestjs/typeorm';
import { ArrayMaxSize, IsArray, IsEmail, IsIn, IsOptional, IsString, IsUUID, Length, MaxLength } from 'class-validator';
import { randomBytes } from 'node:crypto';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, CurrentVendor, PERMISSIONS_KEY, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import {
  ALL_PLATFORM,
  isStorePermission,
  PLATFORM_PERMISSIONS,
  STORE_PERMISSIONS,
  STORE_ROLES,
  SUPER_ADMIN_ROLE_ID,
  SYSTEM_ROLES,
  type Permission,
  type PlatformPermission,
  type StoreRole,
} from '../../common/permissions.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { normalizeEmail } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthModule } from '../auth/auth.module.js';
import { AuthService } from '../auth/auth.service.js';
import { PasswordService } from '../auth/password.service.js';
import { SessionService } from '../auth/session.service.js';
import { MailService } from '../mail/mail.service.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { AccessService } from './access.service.js';

/**
 * Global: checks @Can() platform permissions for staff. Store permissions are checked by
 * ApprovedVendorGuard, which knows the caller's store. @Can lists alternatives (any one is enough).
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly access: AccessService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const wanted = (
      this.reflector.getAllAndOverride<Permission[] | undefined>(PERMISSIONS_KEY, [
        context.getHandler(),
        context.getClass(),
      ]) ?? []
    ).filter((p) => !isStorePermission(p)) as PlatformPermission[];
    if (!wanted.length) return true;
    const user = context.switchToHttp().getRequest<Request>().user;
    if (!user) throw new ForbiddenException('You do not have permission to perform this action');
    const perms = await this.access.staffPermissions(user);
    if (!wanted.some((p) => perms.has(p)))
      throw new ForbiddenException('Your role does not allow this. Ask a Super Admin for access.');
    return true;
  }
}

// ---------------- staff roles & accounts ----------------

class RoleDto {
  @ApiProperty() @IsString() @Length(2, 60) name: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) description?: string;
  @ApiProperty({ type: [String] })
  @IsArray()
  @ArrayMaxSize(100)
  @IsIn(ALL_PLATFORM, { each: true })
  permissions: PlatformPermission[];
}
class CreateStaffMemberDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @Length(1, 80) firstName: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(80) lastName?: string;
  @ApiProperty() @IsString() @Length(10, 128) password: string;
  @ApiProperty() @IsUUID() staffRoleId: string;
}
class AssignRoleDto {
  @ApiProperty() @IsUUID() staffRoleId: string;
}

/** A staff role decides the account type too, which selects the sign-in portal. */
const accountTypeFor = (roleId: string) =>
  roleId === SUPER_ADMIN_ROLE_ID ? Role.SUPER_ADMIN : roleId === SYSTEM_ROLES.support.id ? Role.SUPPORT : Role.ADMIN;

@Injectable()
export class StaffAccessService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly access: AccessService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  catalog() {
    return {
      platform: Object.entries(PLATFORM_PERMISSIONS).map(([key, label]) => ({ key, label })),
      store: Object.entries(STORE_PERMISSIONS).map(([key, label]) => ({ key, label })),
      storeRoles: Object.entries(STORE_ROLES).map(([key, r]) => ({ key, label: r.label, permissions: r.permissions })),
    };
  }

  roles() {
    return this.dataSource.query(
      `SELECT r.id, r.name, r.description, r.permissions, r."isSystem", r."createdAt",
              (SELECT COUNT(*)::int FROM users u WHERE u.status <> 'deleted' AND (u."staffRoleId" = r.id
                 OR (u."staffRoleId" IS NULL AND ((r.id = $1 AND u.role = 'super_admin') OR (r.id = $2 AND u.role = 'admin') OR (r.id = $3 AND u.role = 'support'))))) AS members
         FROM staff_roles r ORDER BY r."isSystem" DESC, r.name`,
      [SUPER_ADMIN_ROLE_ID, SYSTEM_ROLES.admin.id, SYSTEM_ROLES.support.id],
    );
  }

  async createRole(dto: RoleDto, req: Request) {
    const [row] = (await this.dataSource
      .query(`INSERT INTO staff_roles (name, description, permissions) VALUES ($1, $2, $3) RETURNING id`, [
        dto.name.trim(),
        dto.description?.trim() ?? '',
        [...new Set(dto.permissions)],
      ])
      .catch((e: { code?: string }) => {
        if (e.code === '23505') throw new ConflictException('A role with this name exists');
        throw e;
      })) as { id: string }[];
    this.audit.record({
      action: 'access.role_created',
      entityType: 'staff_role',
      entityId: row!.id,
      metadata: { permissions: dto.permissions },
      req,
    });
    return { id: row!.id };
  }

  async updateRole(id: string, dto: RoleDto, req: Request) {
    if (id === SUPER_ADMIN_ROLE_ID) throw new BadRequestException('The Super Admin role always has every permission');
    const rows = (await this.dataSource.query(
      `UPDATE staff_roles SET name = $2, description = $3, permissions = $4 WHERE id = $1 RETURNING id`,
      [id, dto.name.trim(), dto.description?.trim() ?? '', [...new Set(dto.permissions)]],
    )) as [unknown[], number];
    if (!rows[1]) throw new NotFoundException('Role not found');
    this.access.invalidate();
    this.audit.record({
      action: 'access.role_updated',
      entityType: 'staff_role',
      entityId: id,
      metadata: { permissions: dto.permissions },
      req,
    });
    return { id };
  }

  async deleteRole(id: string, req: Request) {
    const [role] = (await this.dataSource.query(`SELECT "isSystem" FROM staff_roles WHERE id = $1`, [id])) as {
      isSystem: boolean;
    }[];
    if (!role) throw new NotFoundException('Role not found');
    if (role.isSystem) throw new BadRequestException('Built-in roles cannot be deleted');
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM users WHERE "staffRoleId" = $1 AND status <> 'deleted'`,
      [id],
    )) as { n: number }[];
    if (n)
      throw new BadRequestException(
        `Move the ${n} staff member${n === 1 ? '' : 's'} with this role to another role first`,
      );
    await this.dataSource.query(`DELETE FROM staff_roles WHERE id = $1`, [id]);
    this.audit.record({ action: 'access.role_deleted', entityType: 'staff_role', entityId: id, req });
  }

  staff() {
    return this.dataSource.query(
      `SELECT u.id, u.email, u."firstName", u."lastName", u.role, u.status, u."mfaEnabledAt", u."createdAt",
              COALESCE(u."staffRoleId", CASE u.role WHEN 'super_admin' THEN $1::uuid WHEN 'admin' THEN $2::uuid WHEN 'support' THEN $3::uuid END) AS "staffRoleId"
         FROM users u WHERE u.role IN ('super_admin', 'admin', 'support') AND u.status <> 'deleted' ORDER BY u."createdAt"`,
      [SUPER_ADMIN_ROLE_ID, SYSTEM_ROLES.admin.id, SYSTEM_ROLES.support.id],
    );
  }

  private async assertRole(roleId: string) {
    const [role] = (await this.dataSource.query(`SELECT id FROM staff_roles WHERE id = $1`, [roleId])) as unknown[];
    if (!role) throw new BadRequestException('Unknown role');
  }

  async createStaff(actor: AuthUser, dto: CreateStaffMemberDto, req: Request) {
    await this.assertRole(dto.staffRoleId);
    if (dto.staffRoleId === SUPER_ADMIN_ROLE_ID && actor.role !== Role.SUPER_ADMIN)
      throw new ForbiddenException('Only a Super Admin can create another Super Admin');
    const email = normalizeEmail(dto.email);
    const [exists] = (await this.dataSource.query(`SELECT 1 FROM users WHERE email = $1`, [email])) as unknown[];
    if (exists) throw new ConflictException('Email already in use');
    const [row] = (await this.dataSource.query(
      `INSERT INTO users (email, "firstName", "lastName", role, "staffRoleId", "passwordHash", "passwordChangedAt", "emailVerifiedAt")
       VALUES ($1, $2, $3, $4, $5, $6, now(), now()) RETURNING id`,
      [
        email,
        dto.firstName.trim(),
        dto.lastName?.trim() || null,
        accountTypeFor(dto.staffRoleId),
        dto.staffRoleId,
        await this.passwords.hash(dto.password),
      ],
    )) as { id: string }[];
    this.audit.record({
      action: 'admin.staff_created',
      entityType: 'user',
      entityId: row!.id,
      metadata: { staffRoleId: dto.staffRoleId },
      req,
    });
    return { id: row!.id };
  }

  async assign(actor: AuthUser, userId: string, roleId: string, req: Request) {
    if (userId === actor.id) throw new ForbiddenException('You cannot change your own role');
    await this.assertRole(roleId);
    const [user] = (await this.dataSource.query(
      `SELECT role FROM users WHERE id = $1 AND role IN ('super_admin', 'admin', 'support')`,
      [userId],
    )) as { role: Role }[];
    if (!user) throw new NotFoundException('Staff member not found');
    const touchesSuper = roleId === SUPER_ADMIN_ROLE_ID || user.role === Role.SUPER_ADMIN;
    if (touchesSuper && actor.role !== Role.SUPER_ADMIN)
      throw new ForbiddenException('Only a Super Admin can grant or remove Super Admin');
    if (user.role === Role.SUPER_ADMIN && roleId !== SUPER_ADMIN_ROLE_ID) {
      const [{ n }] = (await this.dataSource.query(
        `SELECT COUNT(*)::int AS n FROM users WHERE role = 'super_admin' AND status = 'active'`,
      )) as { n: number }[];
      if (n <= 1) throw new BadRequestException('Keep at least one Super Admin');
    }
    const type = accountTypeFor(roleId);
    await this.dataSource.query(`UPDATE users SET "staffRoleId" = $2, role = $3 WHERE id = $1`, [userId, roleId, type]);
    this.access.invalidate(userId);
    // Account type may change (and with it the sign-in portal): start fresh sessions.
    if (type !== user.role) await this.sessions.revokeAllForUser(userId, 'role_changed');
    this.audit.record({
      action: 'admin.staff_role',
      entityType: 'user',
      entityId: userId,
      metadata: { roleId, from: user.role, to: type },
      req,
    });
    return { id: userId };
  }
}

@ApiTags('admin / access')
@Roles(...STAFF_ROLES)
@Controller('admin/access')
export class StaffAccessController {
  constructor(private readonly staffAccess: StaffAccessService) {}

  @Get('permissions')
  catalog() {
    return this.staffAccess.catalog();
  }

  @Can('roles.manage', 'staff.manage')
  @Get('roles')
  roles() {
    return this.staffAccess.roles();
  }

  @Can('roles.manage')
  @Post('roles')
  createRole(@Body() dto: RoleDto, @Req() req: Request) {
    return this.staffAccess.createRole(dto, req);
  }

  @Can('roles.manage')
  @Patch('roles/:id')
  updateRole(@Param('id', ParseUUIDPipe) id: string, @Body() dto: RoleDto, @Req() req: Request) {
    return this.staffAccess.updateRole(id, dto, req);
  }

  @Can('roles.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('roles/:id')
  deleteRole(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.staffAccess.deleteRole(id, req);
  }

  @Can('staff.manage')
  @Get('staff')
  staff() {
    return this.staffAccess.staff();
  }

  @Can('staff.manage')
  @Post('staff')
  createStaff(@CurrentUser() actor: AuthUser, @Body() dto: CreateStaffMemberDto, @Req() req: Request) {
    return this.staffAccess.createStaff(actor, dto, req);
  }

  @Can('staff.manage')
  @Patch('staff/:id')
  assign(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AssignRoleDto,
    @Req() req: Request,
  ) {
    return this.staffAccess.assign(actor, id, dto.staffRoleId, req);
  }
}

// ---------------- store teams ----------------

class InviteMemberDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiProperty() @IsString() @Length(1, 80) firstName: string;
  @ApiProperty({ enum: Object.keys(STORE_ROLES) }) @IsIn(Object.keys(STORE_ROLES)) role: StoreRole;
}
class MemberRoleDto {
  @ApiProperty({ enum: Object.keys(STORE_ROLES) }) @IsIn(Object.keys(STORE_ROLES)) role: StoreRole;
}

const MAX_TEAM = 20;

@Injectable()
export class StoreTeamService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly auth: AuthService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
  ) {}

  list(vendorId: string) {
    return this.dataSource.query(
      `SELECT m.id, m.role, m."createdAt", u.id AS "userId", u.email, u."firstName", u."lastName", u."lastLoginAt",
              (u."passwordChangedAt" > m."createdAt") AS joined, inv."createdAt" AS "invitedAt", inv."expiresAt" AS "inviteExpiresAt"
         FROM vendor_members m JOIN users u ON u.id = m."userId"
         LEFT JOIN LATERAL (SELECT t."createdAt", t."expiresAt" FROM user_tokens t WHERE t."userId" = u.id AND t.type = 'password_reset' ORDER BY t."createdAt" DESC LIMIT 1) inv ON true
        WHERE m."vendorId" = $1 ORDER BY m."createdAt"`,
      [vendorId],
    );
  }

  /**
   * Creates a seller-team account for a new email and emails a link to choose a password.
   * Existing accounts can't be added: a shopper account must not silently become a store login.
   */
  async invite(vendor: VendorContext, actorId: string, dto: InviteMemberDto, req: Request) {
    const email = normalizeEmail(dto.email);
    const [exists] = (await this.dataSource.query(`SELECT 1 FROM users WHERE email = $1`, [email])) as unknown[];
    if (exists)
      throw new ConflictException(
        'This email already has an account. Use a separate work email for store team members.',
      );
    const [{ n }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS n FROM vendor_members WHERE "vendorId" = $1`,
      [vendor.id],
    )) as { n: number }[];
    if (n >= MAX_TEAM) throw new BadRequestException(`A store can have up to ${MAX_TEAM} team members`);
    const userId = await this.dataSource.transaction(async (m) => {
      const [u] = (await m.query(
        `INSERT INTO users (email, "firstName", role, "passwordHash", "passwordChangedAt", "emailVerifiedAt") VALUES ($1, $2, 'vendor', $3, now() - interval '1 second', now()) RETURNING id`,
        [email, dto.firstName.trim(), await this.passwords.hash(randomBytes(24).toString('base64url'))],
      )) as { id: string }[];
      await m.query(`INSERT INTO vendor_members ("vendorId", "userId", role, "invitedById") VALUES ($1, $2, $3, $4)`, [
        vendor.id,
        u!.id,
        dto.role,
        actorId,
      ]);
      return u!.id;
    });
    await this.sendInvite(vendor, userId, email, dto.role);
    this.audit.record({
      action: 'store.member_invited',
      entityType: 'vendor',
      entityId: vendor.id,
      metadata: { userId, role: dto.role },
      req,
    });
    return { id: userId };
  }

  /** Roles a store owner can give, with what each one may do (the same lists the API enforces). */
  roles() {
    return Object.entries(STORE_ROLES).map(([key, r]) => ({
      key,
      label: r.label,
      permissions: r.permissions.map((p) => ({ key: p, label: STORE_PERMISSIONS[p] })),
    }));
  }

  /** A new password link for someone who hasn't joined yet (the old one stops working). */
  async resend(vendor: VendorContext, memberId: string, req: Request) {
    const [m] = (await this.dataSource.query(
      `SELECT m.role, u.id AS "userId", u.email, (u."passwordChangedAt" > m."createdAt") AS joined
         FROM vendor_members m JOIN users u ON u.id = m."userId" WHERE m.id = $1 AND m."vendorId" = $2`,
      [memberId, vendor.id],
    )) as { role: StoreRole; userId: string; email: string; joined: boolean }[];
    if (!m) throw new NotFoundException('Team member not found');
    if (m.joined)
      throw new BadRequestException('They have already joined. They can use "Forgot password" to reset it.');
    await this.sendInvite(vendor, m.userId, m.email, m.role);
    this.audit.record({
      action: 'store.member_reinvited',
      entityType: 'vendor',
      entityId: vendor.id,
      metadata: { userId: m.userId },
      req,
    });
    return { id: memberId };
  }

  private async sendInvite(vendor: VendorContext, userId: string, email: string, role: StoreRole) {
    const link = await this.auth.passwordSetupLink(userId);
    this.mail.sendGeneric(email, `You've been added to ${vendor.storeName}`, {
      audience: 'seller',
      note: 'The link works for 72 hours and only once. If you were not expecting this, you can ignore this email.',
      title: `Join ${vendor.storeName} on the Seller Hub`,
      paragraphs: [
        `You have been added to the store team as ${STORE_ROLES[role].label}.`,
        'Choose your password with the button below (the link works for 72 hours), then sign in at the Seller Hub.',
      ],
      actionUrl: link,
      actionLabel: 'Choose my password',
    });
  }

  async setRole(vendorId: string, memberId: string, role: StoreRole, req: Request) {
    const rows = (await this.dataSource.query(
      `UPDATE vendor_members SET role = $3 WHERE id = $1 AND "vendorId" = $2 RETURNING "userId"`,
      [memberId, vendorId, role],
    )) as [{ userId: string }[], number];
    if (!rows[1]) throw new NotFoundException('Team member not found');
    this.audit.record({
      action: 'store.member_role',
      entityType: 'vendor',
      entityId: vendorId,
      metadata: { memberId, role },
      req,
    });
    return { id: memberId };
  }

  /** Removing a member signs them out everywhere and turns the login back into a plain shopper account. */
  async remove(vendorId: string, memberId: string, req: Request) {
    const rows = (await this.dataSource.query(
      `DELETE FROM vendor_members WHERE id = $1 AND "vendorId" = $2 RETURNING "userId"`,
      [memberId, vendorId],
    )) as [{ userId: string }[], number];
    const userId = rows[0]?.[0]?.userId;
    if (!userId) throw new NotFoundException('Team member not found');
    await this.dataSource.query(`UPDATE users SET role = 'customer' WHERE id = $1 AND role = 'vendor'`, [userId]);
    await this.sessions.revokeAllForUser(userId, 'removed_from_store');
    this.audit.record({
      action: 'store.member_removed',
      entityType: 'vendor',
      entityId: vendorId,
      metadata: { userId },
      req,
    });
  }
}

@ApiTags('vendor / team')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Can('store.team')
@Controller('vendor/team')
export class StoreTeamController {
  constructor(private readonly team: StoreTeamService) {}

  @Get()
  list(@CurrentVendor() vendor: VendorContext) {
    return this.team.list(vendor.id);
  }

  @Get('roles')
  roles() {
    return this.team.roles();
  }

  @Throttle({ default: { limit: 5, ttl: 15 * 60_000 } })
  @Post(':id/resend')
  resend(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.team.resend(vendor, id, req);
  }

  @Post()
  invite(
    @CurrentVendor() vendor: VendorContext,
    @CurrentUser() user: AuthUser,
    @Body() dto: InviteMemberDto,
    @Req() req: Request,
  ) {
    return this.team.invite(vendor, user.id, dto, req);
  }

  @Patch(':id')
  setRole(
    @CurrentVendor() vendor: VendorContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MemberRoleDto,
    @Req() req: Request,
  ) {
    return this.team.setRole(vendor.id, id, dto.role, req);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':id')
  remove(@CurrentVendor() vendor: VendorContext, @Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.team.remove(vendor.id, id, req);
  }
}

@Global()
@Module({
  imports: [AuthModule],
  controllers: [StaffAccessController, StoreTeamController],
  providers: [AccessService, PermissionsGuard, StaffAccessService, StoreTeamService, ApprovedVendorGuard],
  exports: [AccessService, PermissionsGuard, StoreTeamService],
})
export class AccessModule {}

import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { CurrentUser, Roles, Can } from '../../common/decorators.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { CookieService } from '../auth/cookie.service.js';
import {
  AdminUserQueryDto,
  CreateStaffDto,
  DeleteAccountDto,
  UpdateProfileDto,
  UpdateUserRoleDto,
  UpdateUserStatusDto,
} from './dto/users.dto.js';
import { UsersService } from './users.service.js';

@ApiTags('users')
@Controller('users/me')
export class UsersController {
  constructor(
    private readonly users: UsersService,
    private readonly cookies: CookieService,
  ) {}

  @Get()
  me(@CurrentUser() user: AuthUser) {
    return this.users.getProfile(user.id);
  }

  @Patch()
  update(@CurrentUser() user: AuthUser, @Body() dto: UpdateProfileDto) {
    return this.users.updateProfile(user.id, dto);
  }

  @Throttle({ default: { limit: 3, ttl: 15 * 60_000 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  @Post('delete')
  async remove(
    @CurrentUser() user: AuthUser,
    @Body() dto: DeleteAccountDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.users.deleteAccount(user, dto.password, req);
    this.cookies.clearSessionCookies(res);
  }
}

@ApiTags('admin / users')
@Controller('admin/users')
export class AdminUsersController {
  constructor(private readonly users: UsersService) {}

  @Roles(...STAFF_ROLES)
  @Can('customers.view')
  @Get()
  list(@Query() query: AdminUserQueryDto) {
    return this.users.list(query);
  }

  // Declared before ':id' so "stats" is not parsed as an id.
  @Roles(...STAFF_ROLES)
  @Can('customers.view')
  @Get('stats')
  stats() {
    return this.users.customerStats();
  }

  @Roles(...STAFF_ROLES)
  @Can('customers.view')
  @Get(':id')
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.users.getProfile(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('customers.view')
  @Get(':id/summary')
  summary(@Param('id', ParseUUIDPipe) id: string) {
    return this.users.customerSummary(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('customers.manage')
  @Patch(':id/status')
  setStatus(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserStatusDto,
    @Req() req: Request,
  ) {
    return this.users.setStatus(actor, id, dto, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('staff.manage')
  @Patch(':id/role')
  setRole(
    @CurrentUser() actor: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateUserRoleDto,
    @Req() req: Request,
  ) {
    return this.users.setRole(actor, id, dto, req);
  }

  @Roles(...STAFF_ROLES)
  @Can('staff.manage')
  @Post('staff')
  createStaff(@Body() dto: CreateStaffDto, @Req() req: Request, @CurrentUser() actor: AuthUser) {
    return this.users.createStaff(dto, req, actor);
  }
}

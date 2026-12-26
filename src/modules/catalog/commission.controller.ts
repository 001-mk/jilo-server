import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from 'class-validator';
import type { Request } from 'express';
import { Can, CurrentVendor, Roles } from '../../common/decorators.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { VendorContext } from '../../common/types.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import { CommissionService } from './commission.service.js';

const SCOPES = ['global', 'category', 'vendor', 'product'] as const;
const MODES = ['commission', 'markup'] as const;
const TYPES = ['percentage', 'fixed', 'hybrid'] as const;

class RuleDto {
  @ApiPropertyOptional({ description: 'For preview of an edit' }) @IsOptional() @IsUUID() id?: string;
  @ApiProperty({ enum: SCOPES }) @IsIn(SCOPES) scope: (typeof SCOPES)[number];
  @ApiPropertyOptional() @IsOptional() @IsUUID() scopeId?: string | null;
  @ApiProperty({ enum: MODES, description: 'commission = taken from the seller price; markup = added on top of it' })
  @IsIn(MODES)
  mode: (typeof MODES)[number];
  @ApiProperty({ enum: TYPES }) @IsIn(TYPES) type: (typeof TYPES)[number];
  @ApiProperty({ description: 'Percent (percentage, hybrid)' })
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(100)
  rate: number;
  @ApiProperty({ description: 'Minor units per unit (fixed, hybrid)' })
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(10_000_000)
  fixedAmount: number;
  @ApiProperty() @IsBoolean() isActive: boolean;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200) note?: string;
}

@ApiTags('admin / commission')
@Roles(...STAFF_ROLES)
@Can('commission.manage')
@Controller('admin/commission')
export class AdminCommissionController {
  constructor(private readonly commission: CommissionService) {}

  @Get('rules')
  list() {
    return this.commission.list();
  }

  /** Dry run: how many listings a rule would re-price. */
  @Post('preview')
  preview(@Body() dto: RuleDto) {
    return this.commission.preview({ ...dto, scopeId: dto.scopeId ?? null });
  }

  @Post('rules')
  save(@Body() dto: RuleDto, @Req() req: Request) {
    return this.commission.save(dto, req);
  }

  @Delete('rules/:id')
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.commission.remove(id, req);
  }
}

@ApiTags('vendor / commission')
@Roles(Role.VENDOR)
@UseGuards(ApprovedVendorGuard)
@Can('store.products')
@Controller('vendor/commission')
export class VendorCommissionController {
  constructor(private readonly commission: CommissionService) {}

  /** The rule a product would use, so the editor can show "customer pays / you receive". */
  @Get()
  async rule(
    @CurrentVendor() vendor: VendorContext,
    @Query('categoryId', ParseUUIDPipe) categoryId: string,
    @Query('productId', new ParseUUIDPipe({ optional: true })) productId?: string,
  ) {
    const r = await this.commission.ruleFor({ productId, vendorId: vendor.id, categoryId });
    return { mode: r.mode, type: r.type, rate: r.rate, fixedAmount: r.fixedAmount, scope: r.scope };
  }
}

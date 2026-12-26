import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { CurrentUser, CurrentVendor, Public, Roles, Can } from '../../common/decorators.js';
import { EdgeCache } from '../infra/cache-control.js';
import { Role, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser, VendorContext } from '../../common/types.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { ApprovedVendorGuard } from '../vendors/approved-vendor.guard.js';
import {
  AdminReviewQueryDto,
  CreateReviewDto,
  ModerateDto,
  ReplyDto,
  UpdateReviewDto,
  VendorReviewQueryDto,
} from './review.dto.js';
import { ReviewsService } from './reviews.service.js';

const uuid = new ParseUUIDPipe();

@ApiTags('reviews')
@Controller()
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Public()
  @EdgeCache(60)
  @Get('products/:productId/reviews')
  list(@Param('productId', uuid) productId: string, @Query() query: PaginationQueryDto) {
    return this.reviews.listForProduct(productId, query);
  }

  @Throttle({ default: { limit: 10, ttl: 60 * 60_000 } })
  @Post('products/:productId/reviews')
  create(@CurrentUser() user: AuthUser, @Param('productId', uuid) productId: string, @Body() dto: CreateReviewDto) {
    return this.reviews.create(user, productId, dto);
  }

  @Get('reviews/me')
  mine(@CurrentUser() user: AuthUser) {
    return this.reviews.listMine(user.id);
  }

  @Patch('reviews/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: UpdateReviewDto) {
    return this.reviews.update(user.id, id, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('reviews/:id')
  remove(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.reviews.remove(user.id, id);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.reviews')
  @Get('vendor/reviews')
  vendorList(@CurrentVendor() vendor: VendorContext, @Query() query: VendorReviewQueryDto) {
    return this.reviews.vendorList(vendor.id, query);
  }

  @Roles(Role.VENDOR)
  @UseGuards(ApprovedVendorGuard)
  @Can('store.reviews')
  @Post('vendor/reviews/:id/reply')
  reply(@CurrentVendor() vendor: VendorContext, @Param('id', uuid) id: string, @Body() dto: ReplyDto) {
    return this.reviews.vendorReply(vendor.id, id, dto.comment);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Get('admin/reviews')
  adminList(@Query() query: AdminReviewQueryDto) {
    return this.reviews.adminList(query);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Patch('admin/reviews/:id')
  moderate(@Param('id', uuid) id: string, @Body() dto: ModerateDto) {
    return this.reviews.moderate(id, dto.status);
  }
}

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
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request } from 'express';
import { CurrentUser, Public, Roles, Can } from '../../common/decorators.js';
import { EdgeCache } from '../infra/cache-control.js';
import { STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { PaginationQueryDto } from '../../common/utils/pagination.js';
import { TurnstileGuard } from '../cloudflare/turnstile.guard.js';
import { AdminReviewQueryDto, ModerateDto } from '../reviews/review.dto.js';
import {
  CreateBannerDto,
  CreateBlogDto,
  CreateCommentDto,
  CreateEnquiryDto,
  EnquiryStatusDto,
  EnquiryQueryDto,
  UpdateBannerDto,
  UpdateBlogDto,
} from './content.dto.js';
import { ContentService } from './content.service.js';

const uuid = new ParseUUIDPipe();

@ApiTags('content')
@Controller()
export class ContentController {
  constructor(private readonly content: ContentService) {}

  @Public()
  @EdgeCache(300)
  @Get('blogs')
  blogs(@Query() query: PaginationQueryDto) {
    return this.content.publicBlogs(query);
  }

  @Public()
  @EdgeCache(300)
  @Get('blogs/:idOrSlug')
  blog(@Param('idOrSlug') idOrSlug: string) {
    return this.content.publicBlog(idOrSlug.slice(0, 120));
  }

  @Public()
  @EdgeCache(60)
  @Get('blogs/:id/comments')
  comments(@Param('id', uuid) id: string, @Query() query: PaginationQueryDto) {
    return this.content.publicComments(id, query);
  }

  @Throttle({ default: { limit: 5, ttl: 10 * 60_000 } })
  @Post('blogs/:id/comments')
  addComment(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: CreateCommentDto) {
    return this.content.addComment(user, id, dto.comment);
  }

  @Get('blog-comments/me')
  myComments(@CurrentUser() user: AuthUser) {
    return this.content.myComments(user.id);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete('blog-comments/:id')
  deleteComment(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.content.deleteOwnComment(user.id, id);
  }

  @Public()
  // Same short lifetime as GET /site: homepage sections come from /site and their banners from
  // here, so a longer cache here hides new banners (and a new section's banners) for up to an hour.
  @EdgeCache(30, 60)
  @Get('banners')
  banners(@Query('placement') placement?: string) {
    return this.content.publicBanners(placement);
  }

  @Public()
  @UseGuards(TurnstileGuard)
  @Throttle({ default: { limit: 3, ttl: 10 * 60_000 } })
  @Post('enquiries')
  enquiry(@Body() dto: CreateEnquiryDto, @Req() req: Request) {
    return this.content.createEnquiry(dto, req);
  }
}

@ApiTags('admin / content')
@Controller('admin')
export class AdminContentController {
  constructor(private readonly content: ContentService) {}

  @Roles(...STAFF_ROLES)
  @Can('content.view')
  @Get('blogs')
  blogs(@Query() query: PaginationQueryDto) {
    return this.content.adminBlogs(query);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.view')
  @Get('blogs/:id')
  blog(@Param('id', uuid) id: string) {
    return this.content.adminBlog(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.manage')
  @Post('blogs')
  createBlog(@CurrentUser() user: AuthUser, @Body() dto: CreateBlogDto) {
    return this.content.createBlog(user, dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.manage')
  @Patch('blogs/:id')
  updateBlog(@Param('id', uuid) id: string, @Body() dto: UpdateBlogDto) {
    return this.content.updateBlog(id, dto);
  }

  @Roles(...STAFF_ROLES)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('content.manage')
  @Delete('blogs/:id')
  deleteBlog(@Param('id', uuid) id: string) {
    return this.content.deleteBlog(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Get('blog-comments')
  comments(@Query() query: AdminReviewQueryDto) {
    return this.content.adminComments(query);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.moderate')
  @Patch('blog-comments/:id')
  moderateComment(@Param('id', uuid) id: string, @Body() dto: ModerateDto) {
    return this.content.moderateComment(id, dto.status);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.view')
  @Get('banners')
  banners() {
    return this.content.adminBanners();
  }

  @Roles(...STAFF_ROLES)
  @Can('content.manage')
  @Post('banners')
  createBanner(@Body() dto: CreateBannerDto) {
    return this.content.createBanner(dto);
  }

  @Roles(...STAFF_ROLES)
  @Can('content.manage')
  @Patch('banners/:id')
  updateBanner(@Param('id', uuid) id: string, @Body() dto: UpdateBannerDto) {
    return this.content.updateBanner(id, dto);
  }

  @Roles(...STAFF_ROLES)
  @HttpCode(HttpStatus.NO_CONTENT)
  @Can('content.manage')
  @Delete('banners/:id')
  deleteBanner(@Param('id', uuid) id: string) {
    return this.content.deleteBanner(id);
  }

  @Roles(...STAFF_ROLES)
  @Can('enquiries.manage')
  @Get('enquiries')
  enquiries(@Query() query: EnquiryQueryDto) {
    return this.content.adminEnquiries(query);
  }

  @Roles(...STAFF_ROLES)
  @Can('enquiries.manage')
  @Patch('enquiries/:id')
  enquiryStatus(@Param('id', uuid) id: string, @Body() dto: EnquiryStatusDto) {
    return this.content.setEnquiryStatus(id, dto.status);
  }
}

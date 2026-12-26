import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import type { Request } from 'express';
import sanitizeHtml from 'sanitize-html';
import { Brackets, DataSource, type FindOptionsWhere } from 'typeorm';
import { ModerationStatus } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate, type PaginationQueryDto } from '../../common/utils/pagination.js';
import { likeTerm, normalizeEmail, uniqueSlug } from '../../common/utils/text.util.js';
import { MailService } from '../mail/mail.service.js';
import { StorageService } from '../uploads/storage.service.js';
import { User } from '../users/entities/user.entity.js';
import type {
  CreateBannerDto,
  CreateBlogDto,
  CreateEnquiryDto,
  UpdateBannerDto,
  UpdateBlogDto,
} from './content.dto.js';
import { Banner, Blog, BlogComment, Enquiry, type EnquiryStatus } from './content.entities.js';

/** Allow-list sanitiser for admin-authored blog HTML: no scripts, styles, iframes or event handlers. */
export const SANITIZE: sanitizeHtml.IOptions = {
  allowedTags: [...sanitizeHtml.defaults.allowedTags, 'img', 'h1', 'h2', 'figure', 'figcaption'],
  allowedAttributes: {
    a: ['href', 'name', 'target', 'rel'],
    img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
  },
  allowedSchemes: ['https', 'mailto'],
  allowedSchemesByTag: { img: ['https'] },
  transformTags: {
    a: sanitizeHtml.simpleTransform('a', { rel: 'noopener noreferrer nofollow' }),
  },
};

/** Blog list view without the (large) HTML body. */
const BLOG_SUMMARY = {
  id: true,
  title: true,
  slug: true,
  coverImageUrl: true,
  excerpt: true,
  tags: true,
  isPublished: true,
  publishedAt: true,
  createdAt: true,
} as const;

@Injectable()
export class ContentService {
  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly storage: StorageService,
    private readonly mail: MailService,
  ) {}

  private get blogs() {
    return this.dataSource.getRepository(Blog);
  }
  private get comments() {
    return this.dataSource.getRepository(BlogComment);
  }
  private get banners() {
    return this.dataSource.getRepository(Banner);
  }
  private get enquiries() {
    return this.dataSource.getRepository(Enquiry);
  }

  // ---------------- blogs ----------------

  async publicBlogs(query: PaginationQueryDto) {
    const [items, total] = await this.blogs.findAndCount({
      where: { isPublished: true },
      select: BLOG_SUMMARY,
      order: { publishedAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items, total, query);
  }

  async publicBlog(idOrSlug: string) {
    const blog = await this.blogs.findOneBy({
      ...(isUUID(idOrSlug) ? { id: idOrSlug } : { slug: idOrSlug.toLowerCase() }),
      isPublished: true,
    });
    if (!blog) throw new NotFoundException('Post not found');
    return blog;
  }

  async adminBlogs(query: PaginationQueryDto) {
    const [items, total] = await this.blogs.findAndCount({
      select: BLOG_SUMMARY,
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items, total, query);
  }

  /** Full post, drafts included, for the editor. */
  async adminBlog(id: string) {
    const blog = await this.blogs.findOneBy({ id });
    if (!blog) throw new NotFoundException('Post not found');
    return blog;
  }

  createBlog(author: AuthUser, dto: CreateBlogDto) {
    this.storage.assertOwnUrls([dto.coverImageUrl]);
    return this.blogs.save(
      this.blogs.create({
        title: dto.title,
        slug: uniqueSlug(dto.title),
        coverImageUrl: dto.coverImageUrl ?? null,
        excerpt: dto.excerpt ?? '',
        content: sanitizeHtml(dto.content, SANITIZE),
        tags: dto.tags ?? [],
        isPublished: dto.isPublished ?? false,
        publishedAt: dto.isPublished ? new Date() : null,
        authorId: author.id,
      }),
    );
  }

  async updateBlog(id: string, dto: UpdateBlogDto) {
    this.storage.assertOwnUrls([dto.coverImageUrl]);
    const blog = await this.blogs.findOneBy({ id });
    if (!blog) throw new NotFoundException('Post not found');
    const { content, ...rest } = dto;
    Object.assign(blog, rest);
    if (content !== undefined) blog.content = sanitizeHtml(content, SANITIZE);
    if (dto.isPublished && !blog.publishedAt) blog.publishedAt = new Date();
    return this.blogs.save(blog);
  }

  async deleteBlog(id: string) {
    // Comments are removed by ON DELETE CASCADE.
    const { affected } = await this.blogs.delete({ id });
    if (!affected) throw new NotFoundException('Post not found');
  }

  // ---------------- comments ----------------

  async publicComments(blogId: string, query: PaginationQueryDto) {
    const [items, total] = await this.comments.findAndCount({
      where: { blogId, status: ModerationStatus.PUBLISHED },
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items, total, query);
  }

  async addComment(actor: AuthUser, blogId: string, comment: string) {
    if (!(await this.blogs.exists({ where: { id: blogId, isPublished: true } }))) {
      throw new NotFoundException('Post not found');
    }
    const user = await this.dataSource.getRepository(User).findOneByOrFail({ id: actor.id });
    const saved = await this.comments.save(
      this.comments.create({
        blogId,
        userId: actor.id,
        userName: `${user.firstName} ${user.lastName?.[0] ? `${user.lastName[0]}.` : ''}`.trim(),
        comment,
      }),
    );
    return { id: saved.id, status: saved.status, comment: saved.comment, createdAt: saved.createdAt };
  }

  /** The signed-in user's comments, any moderation status, with the post they belong to. */
  myComments(userId: string) {
    return this.comments
      .createQueryBuilder('c')
      .leftJoin('c.blog', 'blog')
      .addSelect(['blog.id', 'blog.title', 'blog.slug'])
      .where('c.userId = :userId', { userId })
      .orderBy('c.createdAt', 'DESC')
      .take(200)
      .getMany();
  }

  async deleteOwnComment(userId: string, id: string) {
    const { affected } = await this.comments.delete({ id, userId });
    if (!affected) throw new NotFoundException('Comment not found');
  }

  async adminComments(query: PaginationQueryDto & { status?: ModerationStatus }) {
    const qb = this.comments
      .createQueryBuilder('c')
      .leftJoin('c.blog', 'blog')
      .addSelect(['blog.id', 'blog.title', 'blog.slug'])
      .orderBy('c.createdAt', 'DESC');
    if (query.status) qb.andWhere('c.status = :status', { status: query.status });
    if (query.search) {
      qb.andWhere('(c.comment ILIKE :term OR c.userName ILIKE :term)', { term: likeTerm(query.search) });
    }
    const [items, total] = await qb.skip(query.skip).take(query.limit).getManyAndCount();
    return paginate(items, total, query);
  }

  async moderateComment(id: string, status: ModerationStatus) {
    const { affected } = await this.comments.update(id, { status });
    if (!affected) throw new NotFoundException('Comment not found');
    return this.comments.findOneByOrFail({ id });
  }

  // ---------------- banners ----------------

  publicBanners(placement?: string) {
    const qb = this.banners
      .createQueryBuilder('b')
      .where('b.isActive = true')
      .andWhere(new Brackets((w) => w.where('b.startsAt IS NULL').orWhere('b.startsAt <= now()')))
      .andWhere(new Brackets((w) => w.where('b.endsAt IS NULL').orWhere('b.endsAt >= now()')))
      .orderBy('b.position', 'ASC');
    if (placement) qb.andWhere('b.placement = :placement', { placement: placement.slice(0, 40) });
    return qb.getMany();
  }

  adminBanners() {
    return this.banners.find({ order: { placement: 'ASC', position: 'ASC' } });
  }

  createBanner(dto: CreateBannerDto) {
    this.storage.assertOwnUrls([dto.imageUrl]);
    return this.banners.save(
      this.banners.create({
        ...dto,
        linkUrl: dto.linkUrl ?? null,
        subtitle: dto.subtitle || null,
        ctaLabel: dto.ctaLabel || null,
        startsAt: dto.startsAt ? new Date(dto.startsAt) : null,
        endsAt: dto.endsAt ? new Date(dto.endsAt) : null,
      }),
    );
  }

  async updateBanner(id: string, dto: UpdateBannerDto) {
    this.storage.assertOwnUrls([dto.imageUrl]);
    const { startsAt, endsAt, subtitle, ctaLabel, ...rest } = dto;
    const { affected } = await this.banners.update(id, {
      ...rest,
      ...(subtitle !== undefined ? { subtitle: subtitle || null } : {}),
      ...(ctaLabel !== undefined ? { ctaLabel: ctaLabel || null } : {}),
      // null clears the date (new Date(null) would be 1970).
      ...(startsAt !== undefined ? { startsAt: startsAt ? new Date(startsAt) : null } : {}),
      ...(endsAt !== undefined ? { endsAt: endsAt ? new Date(endsAt) : null } : {}),
    });
    if (!affected) throw new NotFoundException('Banner not found');
    return this.banners.findOneByOrFail({ id });
  }

  async deleteBanner(id: string) {
    const { affected } = await this.banners.delete({ id });
    if (!affected) throw new NotFoundException('Banner not found');
  }

  // ---------------- enquiries ----------------

  async createEnquiry(dto: CreateEnquiryDto, req: Request) {
    await this.enquiries.insert({
      name: dto.name,
      email: normalizeEmail(dto.email),
      phone: dto.phone ?? null,
      subject: dto.subject ?? '',
      message: dto.message,
      userId: req.user?.id ?? null,
      ip: req.ip?.slice(0, 45) ?? null,
    });
    if (this.mail.adminRecipients.length) {
      this.mail.sendGeneric(this.mail.adminRecipients, `New enquiry from ${dto.name}`, {
        audience: 'staff',
        title: 'New contact enquiry',
        paragraphs: [dto.message],
        details: [
          { label: 'From', value: `${dto.name} <${dto.email}>` },
          { label: 'Subject', value: dto.subject ?? '—' },
        ],
        actionUrl: `${this.mail.appUrl('staff')}/enquiries`,
        actionLabel: 'Reply in admin',
      });
    }
    return { message: 'Thank you. We will get back to you soon.' };
  }

  async adminEnquiries(query: PaginationQueryDto & { status?: EnquiryStatus }) {
    const where: FindOptionsWhere<Enquiry> = query.status ? { status: query.status } : {};
    const [items, total] = await this.enquiries.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip: query.skip,
      take: query.limit,
    });
    return paginate(items, total, query);
  }

  async setEnquiryStatus(id: string, status: EnquiryStatus) {
    const { affected } = await this.enquiries.update(id, { status });
    if (!affected) throw new NotFoundException('Enquiry not found');
    return this.enquiries.findOneByOrFail({ id });
  }
}

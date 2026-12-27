import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Injectable,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiProperty, ApiPropertyOptional, ApiTags, PartialType, PickType } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { InjectDataSource } from '@nestjs/typeorm';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsDateString,
  IsEmail,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUrl,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { randomBytes } from 'node:crypto';
import sanitizeHtml from 'sanitize-html';
import { DataSource } from 'typeorm';
import { Can, CurrentUser, Public, Roles } from '../../common/decorators.js';
import { ADMIN_ROLES, STAFF_ROLES } from '../../common/enums.js';
import type { AuthUser } from '../../common/types.js';
import { paginate, PaginationQueryDto } from '../../common/utils/pagination.js';
import { normalizeEmail } from '../../common/utils/text.util.js';
import { AuditService } from '../audit/audit.service.js';
import { trim } from '../auth/dto/auth.dto.js';
import { TurnstileGuard } from '../cloudflare/turnstile.guard.js';
import { SANITIZE } from '../content/content.service.js';
import { EdgeCache } from '../infra/cache-control.js';
import {
  assertUniqueSections,
  CollectionsSettingsDto,
  FooterSettingsDto,
  HomepageSettingsDto,
  LAYOUT_DEFAULTS,
  NavigationSettingsDto,
} from './site-layout.js';

// ---------- DTOs ----------

class SocialDto {
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) instagram?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) facebook?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) youtube?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) x?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) linkedin?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) pinterest?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) telegram?: string;
  @IsOptional() @IsUrl({ protocols: ['https'], require_protocol: true }) threads?: string;
}
/** One social media link: any network, named by the admin. The shop picks the icon from the address. */
export class SocialLinkDto {
  @ApiProperty({ example: 'Instagram' }) @trim() @IsString() @Length(1, 40) label: string;
  @ApiProperty({ example: 'https://instagram.com/yourshop' })
  @IsUrl({ protocols: ['https'], require_protocol: true }, { message: 'Use a full https:// link' })
  @MaxLength(500)
  url: string;
  @ApiPropertyOptional({ description: 'Icon picked from the built-in social media icons (key, e.g. "instagram")' })
  @IsOptional()
  @Matches(/^[a-z0-9-]{1,40}$/, { message: 'Unknown icon' })
  icon?: string;
  @ApiPropertyOptional({ description: 'Your own logo for this link (uploaded image); used instead of the icon' })
  @IsOptional()
  @IsUrl({ protocols: ['https'], require_protocol: true }, { message: 'Logo must be an https:// image' })
  @MaxLength(512)
  iconUrl?: string;
}
const LEGACY_SOCIAL_LABELS: Record<string, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  youtube: 'YouTube',
  x: 'X',
  linkedin: 'LinkedIn',
  pinterest: 'Pinterest',
  telegram: 'Telegram',
  threads: 'Threads',
};
/** The ordered link list; settings saved before it existed are converted from the old fixed `social` fields. */
const socialLinksOf = (g: Record<string, unknown>): { label: string; url: string; icon?: string; iconUrl?: string }[] =>
  Array.isArray(g.socialLinks)
    ? (g.socialLinks as { label: string; url: string; icon?: string; iconUrl?: string }[])
    : Object.entries((g.social ?? {}) as Record<string, unknown>).flatMap(([k, url]) =>
        typeof url === 'string' && url ? [{ label: LEGACY_SOCIAL_LABELS[k] ?? k, url, icon: k }] : [],
      );

export class GeneralSettingsDto {
  @ApiProperty() @trim() @IsString() @Length(2, 60) marketplaceName: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) tagline?: string;
  @ApiPropertyOptional() @IsOptional() @IsEmail() supportEmail?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(20) supportPhone?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(20) whatsapp?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(300) address?: string;
  @ApiPropertyOptional({ description: 'Shown on the contact page, e.g. "Mon–Sat, 9 am – 7 pm IST"' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(200)
  supportHours?: string;
  @ApiPropertyOptional({ description: 'Show a map of the address on the contact page' })
  @IsOptional()
  @IsBoolean()
  showMap?: boolean;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(120) companyName?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/, { message: 'Enter a valid GSTIN' })
  companyGstin?: string;
  @ApiPropertyOptional({ description: 'Grievance officer (Consumer Protection (E-Commerce) Rules, 2020)' })
  @IsOptional()
  @trim()
  @IsString()
  @MaxLength(80)
  grievanceOfficerName?: string;
  @ApiPropertyOptional() @IsOptional() @IsEmail() grievanceOfficerEmail?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(20) grievanceOfficerPhone?: string;
  @ApiPropertyOptional({ description: 'Old fixed social fields; use socialLinks' })
  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => SocialDto)
  social?: SocialDto;
  @ApiPropertyOptional({ type: [SocialLinkDto], description: 'Social media links, in display order' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => SocialLinkDto)
  socialLinks?: SocialLinkDto[];
}
/** The contact page fields: only Admin and Super Admin may change them (see AdminSiteController.contact). */
export const CONTACT_FIELDS = [
  'supportEmail',
  'supportPhone',
  'whatsapp',
  'supportHours',
  'address',
  'showMap',
  'social',
  'socialLinks',
] as const satisfies readonly (keyof GeneralSettingsDto)[];
export class ContactSettingsDto extends PickType(GeneralSettingsDto, CONTACT_FIELDS) {}
const pickContact = (v: Record<string, unknown>) =>
  Object.fromEntries(CONTACT_FIELDS.filter((k) => v[k] !== undefined).map((k) => [k, v[k]]));
const withoutContact = (v: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(v).filter(([k]) => !(CONTACT_FIELDS as readonly string[]).includes(k)));

export class MaintenanceDto {
  @ApiProperty() @IsBoolean() enabled: boolean;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(300) message?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() until?: string;
}
export class AnnouncementDto {
  @ApiProperty() @IsBoolean() enabled: boolean;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(140) text?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\/[\w\-/?=&%.]*$/, { message: 'Use a path on this site, e.g. /offers' })
  link?: string;
}
export class PageDto {
  @ApiProperty() @trim() @IsString() @Length(2, 120) title: string;
  @ApiProperty()
  @Matches(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, { message: 'Use lowercase letters, numbers and dashes' })
  @MaxLength(80)
  slug: string;
  @ApiProperty() @IsString() @MaxLength(200_000) body: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(70) seoTitle?: string;
  @ApiPropertyOptional() @IsOptional() @trim() @IsString() @MaxLength(170) seoDescription?: string;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() isPublished?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsBoolean() showInFooter?: boolean;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1000) position?: number;
}
export class UpdatePageDto extends PartialType(PageDto) {}
export class SubscribeDto {
  @ApiProperty() @IsEmail() @MaxLength(254) email: string;
  @ApiPropertyOptional() @IsOptional() @IsIn(['footer', 'checkout', 'popup']) source?: string;
}
export class FeaturedDto {
  @ApiProperty() @IsBoolean() isFeatured: boolean;
  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(0) @Max(1000) position?: number;
}
export class NewsletterQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ enum: ['subscribed', 'unsubscribed'] })
  @IsOptional()
  @IsIn(['subscribed', 'unsubscribed'])
  status?: string;
}

const SETTINGS = {
  general: GeneralSettingsDto,
  maintenance: MaintenanceDto,
  announcement: AnnouncementDto,
  homepage: HomepageSettingsDto,
  navigation: NavigationSettingsDto,
  footer: FooterSettingsDto,
  collections: CollectionsSettingsDto,
} as const;
type SettingKey = keyof typeof SETTINGS;
const DEFAULTS: Record<SettingKey, object> = {
  general: { marketplaceName: 'Mogo', social: {} },
  maintenance: { enabled: false },
  announcement: { enabled: false },
  ...LAYOUT_DEFAULTS,
};

/** Site-wide settings (cached for a few seconds: the storefront reads them on every page). */
@Injectable()
export class SiteService {
  private cache: { at: number; value: Record<SettingKey, Record<string, unknown>> } | null = null;

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly audit: AuditService,
  ) {}

  async settings(): Promise<Record<SettingKey, Record<string, unknown>>> {
    if (this.cache && Date.now() - this.cache.at < 10_000) return this.cache.value;
    const rows = (await this.dataSource.query(`SELECT key, value FROM site_settings`)) as {
      key: SettingKey;
      value: Record<string, unknown>;
    }[];
    const value = { ...DEFAULTS } as Record<SettingKey, Record<string, unknown>>;
    for (const r of rows)
      if (r.key in SETTINGS) value[r.key] = { ...(DEFAULTS[r.key] as Record<string, unknown>), ...r.value };
    value.general = { ...value.general, socialLinks: socialLinksOf(value.general) };
    // A maintenance window with an end time switches itself off.
    const m = value.maintenance;
    if (m.enabled && typeof m.until === 'string' && Date.parse(m.until) < Date.now())
      value.maintenance = { ...m, enabled: false };
    this.cache = { at: Date.now(), value };
    return value;
  }

  async save(key: string, body: Record<string, unknown>, actor: AuthUser) {
    if (!(key in SETTINGS)) throw new NotFoundException('Unknown setting');
    await this.dataSource.query(
      `INSERT INTO site_settings (key, value, "updatedById", "updatedAt") VALUES ($1, $2, $3, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, "updatedById" = EXCLUDED."updatedById", "updatedAt" = now()`,
      [key, JSON.stringify(body), actor.id],
    );
    this.cache = null;
    this.audit.record({
      action: `site.${key}_updated`,
      entityType: 'site_settings',
      entityId: key,
      metadata: { by: actor.id, ...(key === 'maintenance' ? body : {}) },
    });
    return this.settings();
  }

  /** What the storefront needs: no internal fields. */
  async publicSite() {
    const s = await this.settings();
    const pages = (await this.dataSource.query(
      `SELECT slug, title FROM cms_pages WHERE "isPublished" AND "showInFooter" ORDER BY position, title`,
    )) as { slug: string; title: string }[];
    return {
      general: s.general,
      maintenance: s.maintenance,
      announcement: s.announcement.enabled ? s.announcement : { enabled: false },
      // Only live sections reach the shop.
      homepage: { sections: ((s.homepage.sections ?? []) as { isActive: boolean }[]).filter((x) => x.isActive) },
      navigation: s.navigation,
      footer: s.footer,
      collections: s.collections,
      pages,
    };
  }

  /** Store details without touching the contact page (that needs Admin or Super Admin). */
  async saveGeneral(dto: GeneralSettingsDto, actor: AuthUser) {
    const current = (await this.settings()).general;
    return this.save('general', { ...withoutContact({ ...dto }), ...pickContact(current) }, actor);
  }

  async contact() {
    return pickContact((await this.settings()).general);
  }

  /** Replaces the contact page fields; a field left out is cleared on the shop. */
  async saveContact(dto: ContactSettingsDto, actor: AuthUser) {
    const current = (await this.settings()).general;
    const next = pickContact({ ...dto });
    // The list replaces the old fixed fields, so a removed link cannot come back from them.
    if (Array.isArray(next.socialLinks)) delete next.social;
    await this.save('general', { ...withoutContact(current), ...next }, actor);
    this.audit.record({ action: 'site.contact_updated', entityType: 'site_settings', entityId: 'general', metadata: { by: actor.id } });
    return this.contact();
  }

  async inMaintenance(): Promise<{ enabled: boolean; message?: string }> {
    const m = (await this.settings()).maintenance;
    return { enabled: Boolean(m.enabled), message: m.message as string | undefined };
  }

  // ---------- pages ----------

  pages() {
    return this.dataSource.query(
      `SELECT id, slug, title, "seoTitle", "seoDescription", "isPublished", "showInFooter", position, "updatedAt", LENGTH(body)::int AS length FROM cms_pages ORDER BY position, title`,
    );
  }

  async page(id: string) {
    const [p] = (await this.dataSource.query(`SELECT * FROM cms_pages WHERE id = $1`, [id])) as Record<
      string,
      unknown
    >[];
    if (!p) throw new NotFoundException('Page not found');
    return p;
  }

  /** Every published page (no bodies), for the storefront sitemap. Capped so the response stays small. */
  publicPages() {
    return this.dataSource.query(
      `SELECT slug, title, "updatedAt" FROM cms_pages WHERE "isPublished" ORDER BY position, title LIMIT 500`,
    ) as Promise<{ slug: string; title: string; updatedAt: Date }[]>;
  }

  async publicPage(slug: string) {
    const [p] = (await this.dataSource.query(
      `SELECT slug, title, body, "seoTitle", "seoDescription", "updatedAt" FROM cms_pages WHERE slug = $1 AND "isPublished"`,
      [slug],
    )) as Record<string, unknown>[];
    if (!p) throw new NotFoundException('Page not found');
    return p;
  }

  async savePage(id: string | null, dto: UpdatePageDto, actor: AuthUser) {
    const values: Record<string, unknown> = { ...dto };
    if (dto.body !== undefined) values.body = sanitizeHtml(dto.body, SANITIZE);
    const entries = Object.entries(values).filter(([, v]) => v !== undefined);
    try {
      if (id) {
        await this.page(id);
        if (entries.length) {
          await this.dataSource.query(
            `UPDATE cms_pages SET ${entries.map(([k], i) => `"${k}" = $${i + 2}`).join(', ')}, "updatedById" = $${entries.length + 2}, "updatedAt" = now() WHERE id = $1`,
            [id, ...entries.map(([, v]) => v), actor.id],
          );
        }
      } else {
        const [row] = (await this.dataSource.query(
          `INSERT INTO cms_pages (${entries.map(([k]) => `"${k}"`).join(', ')}, "updatedById") VALUES (${entries.map((_, i) => `$${i + 1}`).join(', ')}, $${entries.length + 1}) RETURNING id`,
          [...entries.map(([, v]) => v), actor.id],
        )) as { id: string }[];
        id = row!.id;
      }
    } catch (err) {
      if ((err as { code?: string }).code === '23505')
        throw new BadRequestException('Another page already uses this address');
      throw err;
    }
    this.audit.record({ action: 'page.saved', entityType: 'cms_page', entityId: id, metadata: { by: actor.id } });
    return this.page(id);
  }

  async deletePage(id: string, actor: AuthUser) {
    await this.dataSource.query(`DELETE FROM cms_pages WHERE id = $1`, [id]);
    this.audit.record({ action: 'page.deleted', entityType: 'cms_page', entityId: id, metadata: { by: actor.id } });
  }

  // ---------- newsletter ----------

  async subscribe(dto: SubscribeDto) {
    const email = normalizeEmail(dto.email);
    // Same answer whether new or existing, so the form can't be used to test addresses.
    await this.dataSource.query(
      `INSERT INTO newsletter_subscribers (email, source, token) VALUES ($1, $2, $3)
       ON CONFLICT (email) DO UPDATE SET status = 'subscribed', "unsubscribedAt" = NULL`,
      [email, dto.source ?? 'footer', randomBytes(24).toString('hex')],
    );
    return { ok: true };
  }

  async unsubscribe(token: string) {
    if (!/^[a-f0-9]{48}$/.test(token)) throw new BadRequestException('Invalid link');
    await this.dataSource.query(
      `WITH target AS (
         SELECT email FROM newsletter_subscribers WHERE token = $1
         UNION SELECT email FROM viewed_deal_preferences WHERE token = $1
       ), revoked AS (
         DELETE FROM viewed_deal_preferences WHERE email IN (SELECT email FROM target)
       )
       UPDATE newsletter_subscribers SET status = 'unsubscribed', "unsubscribedAt" = now()
       WHERE email IN (SELECT email FROM target)`,
      [token],
    );
    return { ok: true };
  }

  async subscribers(q: NewsletterQueryDto) {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (q.status) conds.push(`status = $${params.push(q.status)}`);
    const search = q.search?.trim();
    if (search) conds.push(`email ILIKE $${params.push(`%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)}`);
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const [{ total }] = (await this.dataSource.query(
      `SELECT COUNT(*)::int AS total FROM newsletter_subscribers ${where}`,
      params,
    )) as { total: number }[];
    const items = await this.dataSource.query(
      `SELECT id, email, status, source, "createdAt", "unsubscribedAt" FROM newsletter_subscribers ${where} ORDER BY "createdAt" DESC LIMIT ${q.limit} OFFSET ${(q.page - 1) * q.limit}`,
      params,
    );
    const [counts] = (await this.dataSource.query(
      `SELECT COUNT(*) FILTER (WHERE status = 'subscribed')::int AS subscribed, COUNT(*) FILTER (WHERE status = 'unsubscribed')::int AS unsubscribed,
              COUNT(*) FILTER (WHERE "createdAt" > now() - interval '30 days')::int AS "last30Days" FROM newsletter_subscribers`,
    )) as Record<string, number>[];
    return { ...paginate(items as unknown[], total, q), counts };
  }

  // ---------- featured stores ----------

  async setFeatured(vendorId: string, dto: FeaturedDto, actor: AuthUser) {
    const rows = (await this.dataSource.query(
      `UPDATE vendors SET "isFeatured" = $2, "featuredPosition" = COALESCE($3, "featuredPosition") WHERE id = $1 AND (NOT $2 OR status = 'approved') RETURNING id`,
      [vendorId, dto.isFeatured, dto.position ?? null],
    )) as [unknown[], number];
    if (!rows[1]) throw new BadRequestException('Only approved sellers can be featured');
    this.audit.record({
      action: 'vendor.featured',
      entityType: 'vendor',
      entityId: vendorId,
      metadata: { ...dto, by: actor.id },
    });
    return { id: vendorId, ...dto };
  }

  featuredStores() {
    return this.dataSource.query(
      `SELECT v.id, v."storeName", v.slug, v.description, v."logoUrl", v."bannerUrl",
              (SELECT COUNT(*)::int FROM products p WHERE p."vendorId" = v.id AND p.status = 'active') AS products,
              (SELECT ROUND(AVG(p."ratingAvg")::numeric, 1) FROM products p WHERE p."vendorId" = v.id AND p.status = 'active' AND p."ratingCount" > 0) AS rating
         FROM vendors v WHERE v."isFeatured" AND v.status = 'approved' ORDER BY v."featuredPosition", v."storeName" LIMIT 24`,
    );
  }
}

const uuid = new ParseUUIDPipe();

@ApiTags('site')
@Controller()
export class PublicSiteController {
  constructor(private readonly site: SiteService) {}

  @Public()
  // Short cache so admin changes (contact details, social links, announcement) show within seconds;
  // the service's own 10 s cache is cleared on every save.
  @EdgeCache(0, 10)
  @Get('site')
  get() {
    return this.site.publicSite();
  }

  @Public()
  @EdgeCache(300)
  @Get('pages')
  pages() {
    return this.site.publicPages();
  }

  @Public()
  @EdgeCache(300)
  @Get('pages/:slug')
  page(@Param('slug') slug: string) {
    if (!/^[a-z0-9-]{1,80}$/.test(slug)) throw new NotFoundException('Page not found');
    return this.site.publicPage(slug);
  }

  @Public()
  @EdgeCache(300)
  @Get('stores-featured')
  featured() {
    return this.site.featuredStores();
  }

  @Public()
  @UseGuards(TurnstileGuard)
  @Throttle({ default: { limit: 5, ttl: 10 * 60_000 } })
  @Post('newsletter')
  subscribe(@Body() dto: SubscribeDto) {
    return this.site.subscribe(dto);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('newsletter/unsubscribe')
  unsubscribe(@Query('token') token: string) {
    return this.site.unsubscribe(token ?? '');
  }
}

@ApiTags('admin / site')
@Roles(...STAFF_ROLES)
@Controller('admin')
export class AdminSiteController {
  constructor(private readonly site: SiteService) {}

  @Can('settings.manage', 'platform.view', 'content.view', 'content.manage')
  @Get('site')
  settings() {
    return this.site.settings();
  }

  @Can('settings.manage')
  @Put('site/general')
  general(@CurrentUser() user: AuthUser, @Body() dto: GeneralSettingsDto) {
    return this.site.saveGeneral(dto, user);
  }

  /** Contact page: email, phone, WhatsApp, hours, address, map and social links. Admin and Super Admin only. */
  @Roles(...ADMIN_ROLES)
  @Get('site/contact')
  contact() {
    return this.site.contact();
  }

  @Roles(...ADMIN_ROLES)
  @Put('site/contact')
  saveContact(@CurrentUser() user: AuthUser, @Body() dto: ContactSettingsDto) {
    return this.site.saveContact(dto, user);
  }

  @Can('settings.manage')
  @Put('site/maintenance')
  maintenance(@CurrentUser() user: AuthUser, @Body() dto: MaintenanceDto) {
    return this.site.save('maintenance', { ...dto }, user);
  }

  @Can('settings.manage')
  @Put('site/announcement')
  announcement(@CurrentUser() user: AuthUser, @Body() dto: AnnouncementDto) {
    if (dto.enabled && !dto.text) throw new BadRequestException('Write the announcement text');
    return this.site.save('announcement', { ...dto }, user);
  }

  @Can('settings.manage', 'content.manage')
  @Put('site/homepage')
  homepage(@CurrentUser() user: AuthUser, @Body() dto: HomepageSettingsDto) {
    const problem = assertUniqueSections(dto);
    if (problem) throw new BadRequestException(problem);
    return this.site.save('homepage', { ...dto }, user);
  }

  @Can('settings.manage')
  @Put('site/navigation')
  navigation(@CurrentUser() user: AuthUser, @Body() dto: NavigationSettingsDto) {
    return this.site.save('navigation', { ...dto }, user);
  }

  @Can('settings.manage')
  @Put('site/footer')
  footer(@CurrentUser() user: AuthUser, @Body() dto: FooterSettingsDto) {
    return this.site.save('footer', { ...dto }, user);
  }

  @Can('settings.manage', 'content.manage')
  @Put('site/collections')
  collections(@CurrentUser() user: AuthUser, @Body() dto: CollectionsSettingsDto) {
    return this.site.save('collections', { ...dto }, user);
  }

  @Can('settings.manage', 'content.view')
  @Get('pages')
  pages() {
    return this.site.pages();
  }

  @Can('settings.manage', 'content.view')
  @Get('pages/:id')
  page(@Param('id', uuid) id: string) {
    return this.site.page(id);
  }

  @Can('settings.manage', 'content.manage')
  @Post('pages')
  create(@CurrentUser() user: AuthUser, @Body() dto: PageDto) {
    return this.site.savePage(null, dto, user);
  }

  @Can('settings.manage', 'content.manage')
  @Patch('pages/:id')
  update(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: UpdatePageDto) {
    return this.site.savePage(id, dto, user);
  }

  @Can('settings.manage')
  @Post('pages/:id/delete')
  remove(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string) {
    return this.site.deletePage(id, user);
  }

  @Can('settings.manage')
  @Get('newsletter')
  newsletter(@Query() q: NewsletterQueryDto) {
    return this.site.subscribers(q);
  }

  @Can('settings.manage', 'vendors.manage')
  @Patch('vendors/:id/featured')
  featured(@CurrentUser() user: AuthUser, @Param('id', uuid) id: string, @Body() dto: FeaturedDto) {
    return this.site.setFeatured(id, dto, user);
  }
}

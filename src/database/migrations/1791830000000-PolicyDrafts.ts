import { MigrationInterface, QueryRunner } from 'typeorm';
import { POLICY_DRAFTS } from '../policy-drafts.js';

/**
 * Fills the empty policy drafts with text that describes how the marketplace works, and adds
 * cancellation-policy and prohibited-items drafts. Never touches a page that has text or is published,
 * and nothing is published: staff review, edit and publish in Website → Pages.
 */
export class PolicyDrafts1791830000000 implements MigrationInterface {
  name = 'PolicyDrafts1791830000000';

  public async up(q: QueryRunner): Promise<void> {
    for (const [i, p] of POLICY_DRAFTS.entries()) {
      await q.query(
        `INSERT INTO cms_pages (slug, title, body, "seoTitle", "seoDescription", "isPublished", "showInFooter", position)
         VALUES ($1, $2, $3, $4, $5, false, true, $6)
         ON CONFLICT (slug) DO UPDATE SET body = EXCLUDED.body, "seoTitle" = COALESCE(cms_pages."seoTitle", EXCLUDED."seoTitle"),
           "seoDescription" = COALESCE(cms_pages."seoDescription", EXCLUDED."seoDescription"), "updatedAt" = now()
         WHERE cms_pages.body = '' AND NOT cms_pages."isPublished"`,
        [p.slug, p.title, p.body, p.seoTitle.slice(0, 70), p.seoDescription.slice(0, 170), 20 + i],
      );
    }
  }

  public async down(q: QueryRunner): Promise<void> {
    // Only clears drafts that still hold exactly the text this migration wrote.
    for (const p of POLICY_DRAFTS)
      await q.query(`UPDATE cms_pages SET body = '' WHERE slug = $1 AND body = $2 AND NOT "isPublished"`, [p.slug, p.body]);
  }
}

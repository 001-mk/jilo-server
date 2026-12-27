import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ViewedDealAlerts1791960000000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE viewed_deal_preferences (
      "userId" uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      email varchar(254) NOT NULL,
      token varchar(48) UNIQUE NOT NULL,
      "enabledAt" timestamptz NOT NULL DEFAULT now()
    )`);
    await q.query(`CREATE TABLE viewed_deal_receipts (
      "userId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      offer text NOT NULL,
      "sentAt" timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY ("userId", offer)
    )`);
    await q.query('CREATE INDEX viewed_deals_recent ON viewed_deal_receipts ("userId", "sentAt")');
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query('DROP TABLE viewed_deal_receipts, viewed_deal_preferences');
  }
}

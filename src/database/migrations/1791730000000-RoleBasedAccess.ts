import { MigrationInterface, QueryRunner } from 'typeorm';
import { SYSTEM_ROLES } from '../../common/permissions.js';

/**
 * Permission-based access: editable staff roles (built-ins seeded with fixed ids), a staff role per
 * staff account (existing staff keep exactly the access they had), and seller store teams.
 */
export class RoleBasedAccess1791730000000 implements MigrationInterface {
  name = 'RoleBasedAccess1791730000000';

  public async up(q: QueryRunner): Promise<void> {
    await q.query(`CREATE TABLE "staff_roles" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "name" character varying(60) NOT NULL,
      "description" character varying(200) NOT NULL DEFAULT '',
      "permissions" text array NOT NULL DEFAULT '{}',
      "isSystem" boolean NOT NULL DEFAULT false,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_staff_roles" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_staff_roles_name" UNIQUE ("name")
    )`);
    for (const r of Object.values(SYSTEM_ROLES)) {
      await q.query(
        `INSERT INTO "staff_roles" (id, name, description, permissions, "isSystem") VALUES ($1, $2, $3, $4, true)`,
        [r.id, r.name, r.description, [...r.permissions]],
      );
    }
    await q.query(`ALTER TABLE "users" ADD COLUMN "staffRoleId" uuid`);
    await q.query(
      `ALTER TABLE "users" ADD CONSTRAINT "FK_users_staff_role" FOREIGN KEY ("staffRoleId") REFERENCES "staff_roles"("id") ON DELETE SET NULL`,
    );
    // Existing staff keep exactly what they had.
    await q.query(`UPDATE "users" SET "staffRoleId" = $1 WHERE role = 'super_admin'`, [SYSTEM_ROLES.superAdmin.id]);
    await q.query(`UPDATE "users" SET "staffRoleId" = $1 WHERE role = 'admin'`, [SYSTEM_ROLES.admin.id]);
    await q.query(`UPDATE "users" SET "staffRoleId" = $1 WHERE role = 'support'`, [SYSTEM_ROLES.support.id]);

    await q.query(`CREATE TABLE "vendor_members" (
      "id" uuid NOT NULL DEFAULT uuid_generate_v4(),
      "vendorId" uuid NOT NULL,
      "userId" uuid NOT NULL,
      "role" character varying(20) NOT NULL,
      "invitedById" uuid,
      "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
      CONSTRAINT "PK_vendor_members" PRIMARY KEY ("id"),
      CONSTRAINT "UQ_vendor_members_user" UNIQUE ("userId"),
      CONSTRAINT "FK_vendor_members_vendor" FOREIGN KEY ("vendorId") REFERENCES "vendors"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_vendor_members_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await q.query(`CREATE INDEX "IDX_vendor_members_vendor" ON "vendor_members" ("vendorId")`);
  }

  public async down(q: QueryRunner): Promise<void> {
    // Team members lose their store login (they become plain shopper accounts again).
    await q.query(`UPDATE "users" SET role = 'customer' WHERE id IN (SELECT "userId" FROM "vendor_members")`);
    await q.query(`DROP TABLE IF EXISTS "vendor_members"`);
    await q.query(`ALTER TABLE "users" DROP CONSTRAINT IF EXISTS "FK_users_staff_role"`);
    await q.query(`ALTER TABLE "users" DROP COLUMN IF EXISTS "staffRoleId"`);
    await q.query(`DROP TABLE IF EXISTS "staff_roles"`);
  }
}

/**
 * Creates the first super admin. Run once after migrations:
 *   SEED_ADMIN_EMAIL=you@example.com SEED_ADMIN_PASSWORD='long-unique-password' npm run seed:admin
 */
import 'dotenv/config';
import argon2 from 'argon2';
import { Role } from '../common/enums.js';
import { normalizeEmail } from '../common/utils/text.util.js';
import { User } from '../modules/users/entities/user.entity.js';
import dataSource from './data-source.js';

const email = process.env.SEED_ADMIN_EMAIL;
const password = process.env.SEED_ADMIN_PASSWORD;

if (!email || !password || password.length < 12) {
  console.error('Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (at least 12 characters).');
  process.exit(1);
}

await dataSource.initialize();
try {
  const users = dataSource.getRepository(User);
  const normalized = normalizeEmail(email);
  if (await users.exists({ where: { role: Role.SUPER_ADMIN }, withDeleted: true })) {
    console.log('A super admin already exists. No changes made.');
  } else if (await users.exists({ where: { email: normalized }, withDeleted: true })) {
    console.log('The configured email already exists. No changes made.');
  } else {
    await users.insert({
      email: normalized,
      firstName: 'Super',
      lastName: 'Admin',
      role: Role.SUPER_ADMIN,
      passwordHash: await argon2.hash(password, {
        type: argon2.argon2id,
        memoryCost: 19_456,
        timeCost: 2,
        parallelism: 1,
      }),
      emailVerifiedAt: new Date(),
      passwordChangedAt: new Date(),
    });
    console.log('Super admin created.');
  }
} finally {
  await dataSource.destroy();
}

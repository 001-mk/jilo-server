import { DataSource } from 'typeorm';
import { configuration } from '../config/configuration.js';
import { typeOrmOptions } from './typeorm.config.js';

try {
  process.loadEnvFile();
} catch {
  // No .env file: use the real environment.
}

/** Used by the TypeORM CLI: npm run migration:generate / migration:run. */
export default new DataSource(
  typeOrmOptions(configuration().postgres, false, process.env.NEON_CLI_DNS_FALLBACK === 'true'),
);
